import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage, hasErrorCode } from "../shared/unknown.ts";
import { RunnerPreparation, type RunnerStandby } from "./actor-spawn.ts";
import {
  attachmentSchema,
  escalationResolutionSchema,
  successorSchema,
  type Attachment,
  type Escalation,
  type Launch,
  type OverseerLaunch,
} from "./contracts.ts";
import { retireAttachment, retainedForRuntime, forgetRetainedOwner } from "./attachment.ts";
import { loadSDK, runtimeEntry } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import {
  assertContinuationMode,
  continuationLaunch,
  continuationThinkingDiagnostics,
  resolveContinuationTarget,
  resolveTargetTrust,
} from "./launch.ts";
import { assertReasoningChoice } from "./persistent.ts";
import { checkpointEvidenceLines } from "./overseer-evidence.ts";
import { resolveActiveEscalation } from "./overseer-pause.ts";
import { OwnershipLock, serializeLocalOwnership } from "./ownership-lock.ts";
import { awaitParkRestore } from "./parking.ts";
import { ensureActor, inspectActorClaim, possiblyLive } from "./process.ts";
import { branchReports, markHandled, resolveReportIds } from "./reports.ts";
import { continuationDecision, hasQueuedRun, readRunState, runEscalation } from "./run-state.ts";
import { stopChildren, stopRun } from "./shutdown.ts";
import {
  conversation,
  enqueue,
  inventoryReader,
  latest,
  launchAt,
  read,
  savedLaunch,
  resolveRunId,
  runDirectory,
  RUN_ID_HELP,
  successor,
} from "./storage.ts";
import { readCanonicalResult } from "./usage.ts";
import {
  assertSpawnCwd,
  repeatsCwdReset,
  resolveCwd,
  resolveDelegatedCwd,
  sameDirectory,
} from "./cwd.ts";
import type { RunsInput } from "./tool-schemas.ts";
import {
  renderInspection,
  renderInventory,
  renderReceipt,
  renderUnhandled,
  toolResult,
  type ToolReply,
} from "./view.ts";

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
  readonly standby?: { runners: RunnerStandby; id: string };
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
  using preparation = new RunnerPreparation(signal, ownerCtx.standby);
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

function attachmentStillRetired(base: string, retiredGeneration: string): boolean {
  const current = read(path.join(base, "attachment.json"), attachmentSchema);
  return current === undefined || (!current.attached && current.generation === retiredGeneration);
}

export async function releaseOwnerAttachment(options: OwnerAttachmentRelease): Promise<void> {
  const retired = retireAttachment(options);
  if (retired === undefined) {
    return;
  }
  await stopChildren(options.base, options.owner, options.report, () =>
    attachmentStillRetired(options.base, retired.generation),
  );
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
  readonly pi?: ExtensionAPI;
  readonly inventoryScope?: object;
  readonly base: string;
  readonly owner: string;
  readonly shutdown: AbortSignal;
  readonly ctx?: ExtensionContext | undefined;
  readonly executionCwd?: (() => string) | undefined;
  readonly activeOverseer: (launch: Launch) => OverseerLaunch | null | undefined;
  readonly standingRules?: (() => string | undefined) | undefined;
  readonly scanCompletions: () => void;
  readonly report: (message: string) => void;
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

function overrideConflicts(launch: Launch, input: RunsInput, cwd: boolean): string[] {
  const savedModel = `${launch.provider}/${launch.model}`;
  const acceptedModels = new Set([savedModel, `${savedModel}:${launch.thinking}`]);
  const checks: readonly [string, boolean][] = [
    ["cwd", cwd],
    ["model", input.model !== undefined && !acceptedModels.has(input.model)],
    ["readOnly", input.readOnly !== undefined && input.readOnly !== (launch.readOnly === true)],
    [
      "thinking",
      input.thinking !== undefined &&
        (launch.persistent === true || input.thinking !== launch.thinking),
    ],
    [
      "persistent",
      input.persistent !== undefined && input.persistent !== (launch.persistent === true),
    ],
  ];
  return checks.filter(([, conflict]) => conflict).map(([name]) => name);
}

function assertRetryOverridesUnchanged(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
): void {
  const cwd =
    input.cwd !== undefined &&
    !repeatsCwdReset(launch, resolveCwd(parentExecutionCwd(ownerCtx), input.cwd));
  const conflicts = overrideConflicts(launch, input, cwd);
  if (conflicts.length > 0) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission in ${launch.cwd}; ${conflicts.join(", ")} cannot be changed while retrying an unadmitted run. Omit these fields to replay the saved choices.`,
    );
  }
}

function hasPublishedSuccessor(base: string, launch: Launch): boolean {
  if (launch.predecessor === undefined || launch.predecessor === launch.id) {
    return false;
  }
  const link = read(
    path.join(runDirectory(base, launch.predecessor), "successor.json"),
    successorSchema,
  );
  return link?.id === launch.id;
}

function enqueueRecoveredRun(base: string, launch: Launch): void {
  const ownership = new OwnershipLock(conversation(base, launch));
  try {
    const currentClaim = inspectActorClaim(base, launch);
    if (readCanonicalResult(base, launch) !== undefined) {
      throw new Error(
        `Run ${launch.id} has already settled. No retry was launched. Inspect with agent_runs inspect id=${launch.id}.`,
      );
    }
    if (hasQueuedRun(base, launch)) {
      return;
    }
    if (currentClaim.kind !== "absent") {
      throw new Error(
        `Run ${launch.id} is awaiting native admission without an absent claim or queued Run command. No retry was launched. Inspect with agent_runs inspect id=${launch.id}.`,
      );
    }
    try {
      enqueue(base, launch, { action: "run" });
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST") || !hasQueuedRun(base, launch)) {
        throw error;
      }
    }
  } finally {
    ownership.close();
  }
}

async function retryContinuation(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
  signal: AbortSignal,
): Promise<ToolReply> {
  const { base, shutdown, ctx } = ownerCtx;
  try {
    assertSpawnCwd(launch.cwd, "Saved child", { continueHint: false });
  } catch (error) {
    throw new Error(
      `${errorMessage(error)} Retrying unadmitted run ${launch.id} cannot switch cwd; delegate fresh work in an existing directory or restore that path.`,
      { cause: error },
    );
  }
  assertRetryOverridesUnchanged(ownerCtx, launch, input);
  const prompt = input.prompt ?? launch.prompt;
  const queued = hasQueuedRun(base, launch);
  const claim = inspectActorClaim(base, launch);
  const canRecover =
    !queued &&
    claim.kind === "absent" &&
    prompt === launch.prompt &&
    hasPublishedSuccessor(base, launch);
  if (!queued && !canRecover) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission but has no matching queued Run command. No retry was launched. Inspect with agent_runs inspect id=${launch.id} before delegating new work.`,
    );
  }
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
  if (prompt !== launch.prompt) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission with no live actor. The prompt did not match; nothing was sent. Retry with agent_runs continue id=${launch.id} without prompt to reuse the saved prompt.`,
    );
  }
  using preparation = new RunnerPreparation(signal);
  await assertContinuationMode(base, launch, preparation.signal);
  signal.throwIfAborted();
  if (!queued) {
    enqueueRecoveredRun(base, launch);
  }
  preparation.bind(launch);
  await ensureActor(base, launch, shutdown);
  if (launch.predecessor !== undefined) {
    handlePredecessor(ownerCtx, launch.predecessor);
  }
  return renderReceipt(base, launch, ctx, { receipt: "continuation" });
}

function rejectClosedCheckpoint(
  base: string,
  id: string,
  checkpointId: string | undefined,
  state: "live" | "settled" | "interrupted" | "pending",
): void {
  if (checkpointId === undefined) {
    return;
  }
  const resolution = read(
    path.join(runDirectory(base, id), "escalation-resolution.json"),
    escalationResolutionSchema,
  );
  const released =
    resolution?.escalationId === checkpointId && resolution.verdict !== "stopped"
      ? `Checkpoint ${checkpointId} for run ${id} was already ${resolution.verdict === "approved" ? "approved" : "released with a correction"}. `
      : "";
  const problem = `${released}Run ${id} has no active Overseer pause.`;
  switch (state) {
    case "live":
      throw new Error(`${problem} Omit checkpointId and pass a prompt to guide the live child.`);
    case "settled":
      throw new Error(
        `${released}Run ${id} has finished. Omit checkpointId and pass a new continuation prompt.`,
      );
    case "interrupted":
      throw new Error(`${problem} Omit checkpointId and pass a new continuation prompt.`);
    case "pending":
      throw new Error(
        `${problem} Omit checkpointId and prompt to retry native admission with the saved prompt.`,
      );
  }
}

function resumeCheckpoint(id: string, checkpointId: string): string {
  return `Approve with agent_runs({ action: "continue", id: ${JSON.stringify(id)}, checkpointId: ${JSON.stringify(checkpointId)} }); add prompt to steer instead.`;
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
        resumeCheckpoint(launch.id, active.id),
      ].join("\n"),
    );
  }
  const command = enqueue(base, launch, { action: "steer", prompt });
  return renderReceipt(base, launch, ctx, {
    receipt: "guidance",
    command,
    ...(active ? { checkpointId: active.id } : {}),
    note:
      active === undefined
        ? "Guidance queued, not actual completion or model consumption."
        : `Steer queued behind pause: ${active.summary}\n${resumeCheckpoint(launch.id, active.id)}`,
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
      checkpointId: active.id,
      note: "Checkpoint released with steering correction (re-review required before settling).",
    });
  }
  return renderReceipt(base, launch, ctx, {
    receipt: "checkpoint-approved",
    checkpointId: active.id,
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
    rejectClosedCheckpoint(ownerCtx.base, launch.id, input.checkpointId, "live");
  } else if (input.checkpointId !== undefined) {
    if (input.checkpointId !== active.id) {
      throw new Error(
        `Checkpoint ${input.checkpointId} does not match active pause ${active.id}. ${resumeCheckpoint(launch.id, active.id)}`,
      );
    }
    return continuePausedCheckpoint(ownerCtx, launch, active, input.prompt);
  }
  return queueGuidance(ownerCtx, launch, input.prompt, active);
}

function rejectGuidanceOverrides(launch: Launch, input: RunsInput): void {
  const conflicts = overrideConflicts(launch, input, input.cwd !== undefined);
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot change ${conflicts.join(", ")} while steering a live or paused child run (${launch.id}). Omit these fields; change them only when resuming a settled run.`,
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
  const resolved = await resolveContinuationTarget(
    base,
    {
      ...launch,
      entry: runtimeEntry(),
      cwd: targetCwd ?? launch.cwd,
      trusted: trusted ?? launch.trusted,
    },
    {
      model: input.model,
      thinking: input.thinking,
      persistent: input.persistent,
    },
    signal,
  );
  return { targetCwd, trusted, cwdChanged, resolved };
}

function continuationDiagnostics(
  launch: Launch,
  resolved: Awaited<ReturnType<typeof resolveContinuationTarget>>,
  ctx: ExtensionContext | undefined,
): string[] {
  if (resolved.modelChanged) {
    return [
      `Switching model (${launch.provider}/${launch.model} -> ${resolved.provider}/${resolved.model}) on continuation may invalidate prompt cache.`,
    ];
  }
  return continuationThinkingDiagnostics({
    provider: resolved.provider,
    modelId: resolved.model,
    previousThinking: launch.thinking,
    nextThinking: resolved.persistent ? undefined : resolved.thinking,
    ctx,
  });
}

function persistentOverride(
  launch: Launch,
  input: RunsInput,
  resolvedPersistent: boolean,
): boolean | undefined {
  return resolvedPersistent !== (launch.persistent === true) || input.persistent !== undefined
    ? resolvedPersistent
    : undefined;
}

function handlePredecessor({ pi, ctx, owner, report }: OwnerRunContext, id: string): void {
  if (!pi || !ctx || ctx.sessionManager.getSessionId() !== owner) {
    return;
  }
  try {
    markHandled(pi, owner, branchReports(ctx.sessionManager), [id]);
  } catch (error) {
    // The successor already exists. A journal error must not invite a second continuation.
    report(`Continued ${id}, but could not mark its report handled: ${errorMessage(error)}`);
  }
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
  const { targetCwd, trusted, cwdChanged, resolved } = target;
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
    provider: resolved.provider,
    model: resolved.model,
    readOnly: input.readOnly,
    thinking: resolved.thinking,
    persistent: persistentOverride(launch, input, resolved.persistent),
  });
  if (!next) {
    return existingSuccessor(ownerCtx, latest(base, launch), input);
  }
  // Only the published winner may become executable. A retry can repair a missing command.
  enqueue(base, next, { action: "run" });
  preparation.bind(next);
  await ensureActor(base, next, shutdown, {
    replaceLiveActor: cwdChanged || resolved.modelChanged,
  });
  handlePredecessor(ownerCtx, launch.id);
  const diagnostics = continuationDiagnostics(launch, resolved, ctx);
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
  if (!fs.existsSync(launch.sessionFile)) {
    throw new Error("Missing saved native session; no process was launched.");
  }
  const state = readRunState(base, launch);
  const claim = state.kind === "admitted" ? inspectActorClaim(base, launch) : undefined;
  if (continuationDecision(state, possiblyLive(claim)) === "guidance") {
    rejectGuidanceOverrides(launch, input);
    return continueLiveGuidance(ownerCtx, launch, input);
  }
  assertReasoningChoice(input, input.model === undefined ? launch.persistent : false);
  const checkpointState = {
    settled: "settled",
    admitted: "interrupted",
    "saved-unadmitted": "pending",
  } as const;
  rejectClosedCheckpoint(base, launch.id, input.checkpointId, checkpointState[state.kind]);
  if (state.kind === "saved-unadmitted") {
    return retryContinuation(ownerCtx, launch, input, signal);
  }
  if (input.prompt === undefined) {
    throw new Error(CONTINUE_PROMPT_REQUIRED);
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
  if (input.ids !== undefined && input.action !== "handled") {
    throw new Error('ids is only supported with action: "handled".');
  }
  if (input.action === "continue") {
    return;
  }
  if (input.checkpointId !== undefined) {
    throw new Error('checkpointId is only supported with action: "continue".');
  }
  if (input.cwd !== undefined) {
    throw new Error('cwd is only supported with action: "continue".');
  }
  if (input.model !== undefined) {
    throw new Error('model is only supported with action: "continue".');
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

function reportAction({ pi, ctx, owner }: OwnerRunContext, input: RunsInput): ToolReply {
  if (!pi || !ctx || ctx.sessionManager.getSessionId() !== owner) {
    throw new Error("Child report decisions require the owning Pi main.");
  }
  const reports = branchReports(ctx.sessionManager);
  if (input.action === "unhandled") {
    return renderUnhandled(reports, input.offset ?? 0);
  }
  const ids = resolveReportIds(reports, input);
  markHandled(pi, owner, reports, ids);
  return toolResult({ ids }, `Handled ${ids.length} child report${ids.length === 1 ? "" : "s"}.`);
}

function validateInspectRange({ offset = 0, endOffset }: RunsInput): void {
  if (endOffset !== undefined && endOffset <= offset) {
    throw new Error("endOffset must be greater than offset (exclusive byte range).");
  }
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
  if (input.action === "unhandled" || input.action === "handled") {
    return reportAction(ownerCtx, input);
  }
  if (input.action === "list") {
    const reader = inventoryReader(ownerCtx.inventoryScope ?? ownerCtx.shutdown, base, owner);
    const all = reader.ids
      .map((id) => {
        try {
          return reader.launch(id);
        } catch {
          return { id, status: "unavailable" as const };
        }
      })
      .filter((entry) => entry !== undefined);
    return renderInventory(base, all, ctx, { ...input, reader });
  }
  if (input.id === undefined || input.id.trim() === "") {
    throw new Error(`id is required. ${RUN_ID_HELP}`);
  }
  const resolvedId = resolveRunId(base, input.id);
  if (input.action === "inspect") {
    validateInspectRange(input);
    return renderInspection(base, savedLaunch(base, resolvedId, owner), ctx, {
      ...input,
      scanCompletions: ownerCtx.scanCompletions,
    });
  }
  ownerCtx.scanCompletions();
  const original = launchAt(base, resolvedId, owner);
  const launch = latest(base, original);
  if (input.action === "stop") {
    signal.throwIfAborted();
    return stopOwnerRun(ownerCtx, launch);
  }
  return continueRun(ownerCtx, launch, input, signal);
}
