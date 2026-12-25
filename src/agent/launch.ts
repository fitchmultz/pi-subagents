import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Launch, OverseerLaunch } from "./contracts.ts";
import type { DelegateInput } from "./tool-schemas.ts";
import { loadHostAI, loadSDK, packageRoot, runtimeEntry } from "./host.ts";
import {
  assertFixedMode,
  assertLaunchModel,
  assertPersistentModel,
  assertReasoningChoice,
  hasHostedDeadline,
  type ReasoningModel,
} from "./persistent.ts";
import { nativeModelThinking, preflight, selectedModel, type ModelContext } from "./preflight.ts";
import { RunnerPreparation } from "./actor-spawn.ts";
import { generation, parkedFile } from "./generation.ts";
import { pendingActorReset } from "./run-state.ts";
import { actor, inspectActorClaim, possiblyLive } from "./process.ts";
import { resolveDelegatedCwd, sameDirectory } from "./cwd.ts";
import { captureOwnerContext } from "./overseer.ts";
import { conversation, runDirectory, write } from "./storage.ts";
import { recordAt } from "../shared/unknown.ts";

export interface LaunchContext extends ModelContext {
  readonly cwd: string;
  readonly isProjectTrusted: () => boolean;
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getSessionId" | "getSessionFile" | "getHeader" | "getBranch"
  >;
}

type ModelRegistryView = LaunchContext["modelRegistry"];

function ownerSnapshot(
  overseer: OverseerLaunch | null | undefined,
  manager: LaunchContext["sessionManager"] | undefined,
  standingRules: string | undefined,
  capture?: () => string | undefined,
): Pick<Launch, "ownerContext" | "standingRules"> {
  if (overseer?.enabled !== true) {
    return {};
  }
  const read = capture ?? (() => manager && captureOwnerContext(manager));
  const ownerContext = read();
  return {
    ...(ownerContext !== undefined ? { ownerContext } : {}),
    ...(standingRules !== undefined ? { standingRules } : {}),
  };
}

/** Refresh the branch snapshot on a copy; headless callers only have the saved intent. */
export function continuationLaunch(
  launch: Launch,
  overseer: OverseerLaunch | null | undefined,
  manager: LaunchContext["sessionManager"] | undefined,
  standingRules?: string,
): Launch {
  const active = overseer === undefined ? launch.overseer : overseer;
  if (active?.enabled === true && manager === undefined) {
    return launch;
  }
  const { ownerContext: _ownerContext, standingRules: _standingRules, ...rest } = launch;
  return { ...rest, ...ownerSnapshot(active, manager, standingRules) };
}

export function resolveTargetTrust(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  cwd: string,
  agentDir: string,
  context?: Pick<LaunchContext, "cwd" | "isProjectTrusted">,
): boolean {
  if (context !== undefined && sameDirectory(cwd, context.cwd)) {
    return context.isProjectTrusted();
  }
  if (!sdk.hasTrustRequiringProjectResources(cwd)) {
    return true;
  }
  const remembered = new sdk.ProjectTrustStore(agentDir).get(cwd);
  if (remembered !== null) {
    return remembered;
  }
  const settings = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  return settings.getDefaultProjectTrust() === "always";
}

function cacheSessionId(
  manager: Pick<ExtensionContext["sessionManager"], "getHeader" | "getSessionId">,
): string {
  const header = manager.getHeader();
  return header !== null && "cacheSessionId" in header && typeof header.cacheSessionId === "string"
    ? header.cacheSessionId
    : manager.getSessionId();
}

function savedSessionHeader(
  input: DelegateInput,
  header: NonNullable<ReturnType<ExtensionContext["sessionManager"]["getHeader"]>>,
  context: LaunchContext,
) {
  if (input.context !== "fork") {
    return header;
  }
  return {
    ...header,
    parentSession: context.sessionManager.getSessionFile(),
    cacheSessionId: cacheSessionId(context.sessionManager),
  };
}

function optionalLaunchFields(options: {
  name?: string | undefined;
  readOnly?: boolean | undefined;
  persistent?: boolean | undefined;
  overseer?: OverseerLaunch | undefined;
}) {
  return {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.persistent === true ? { persistent: true } : {}),
    ...(options.overseer !== undefined ? { overseer: options.overseer } : {}),
  };
}

function togglesClaudeThinking(
  model: NonNullable<ExtensionContext["model"]>,
  previous: ThinkingLevel,
  next: ThinkingLevel,
): boolean {
  // Anthropic drops effort markers when thinking is disabled. Models with
  // off: null stay in adaptive mode, even when the caller requests "off".
  return (
    model.api === "anthropic-messages" &&
    model.reasoning &&
    model.thinkingLevelMap?.off !== null &&
    (previous === "off") !== (next === "off")
  );
}

function mayInvalidateCacheOnThinkingChange(
  registry: ModelRegistryView | undefined,
  { provider, id }: { provider: string; id: string },
  previous: ThinkingLevel,
  next: ThinkingLevel,
): boolean {
  // Rotation can select ChatGPT sign-in even when the catalog advertises effort updates.
  if (registry === undefined || provider === "chatgpt-rotate") {
    return true;
  }
  const model = registry.find(provider, id);
  if (model === undefined || (provider === "openai" && registry.isUsingOAuth(model))) {
    return true;
  }
  return (
    recordAt(model, "compat")?.supportsMidConvoEffort !== true ||
    togglesClaudeThinking(model, previous, next)
  );
}

export function continuationThinkingDiagnostics(options: {
  readonly provider: string;
  readonly modelId: string;
  readonly previousThinking: ThinkingLevel;
  readonly nextThinking: ThinkingLevel | undefined;
  readonly ctx?: Pick<LaunchContext, "modelRegistry"> | undefined;
}): string[] {
  const { provider, modelId, previousThinking, nextThinking, ctx } = options;
  if (nextThinking === undefined || nextThinking === previousThinking) {
    return [];
  }
  if (
    !mayInvalidateCacheOnThinkingChange(
      ctx?.modelRegistry,
      { provider, id: modelId },
      previousThinking,
      nextThinking,
    )
  ) {
    return [];
  }
  return [
    `Changing thinking (${previousThinking} -> ${nextThinking}) on continuation with ${provider}/${modelId} may invalidate prompt cache.`,
  ];
}

function reportForkCacheDiagnostics(options: {
  readonly input: DelegateInput;
  readonly context: LaunchContext;
  readonly parentThinking: ThinkingLevel;
  readonly selection: { model: ReasoningModel; thinking: ThinkingLevel };
  readonly onDiagnostic: ((message: string) => void) | undefined;
}): void {
  const { input, context, parentThinking, selection, onDiagnostic } = options;
  const parentModel = context.model;
  if (input.context !== "fork" || parentModel === undefined || onDiagnostic === undefined) {
    return;
  }
  if (selection.model.provider !== parentModel.provider || selection.model.id !== parentModel.id) {
    onDiagnostic(
      `Forking across models (${parentModel.provider}/${parentModel.id} -> ${selection.model.provider}/${selection.model.id}) may miss the parent prompt cache; prefer context: "fresh" or omit model.`,
    );
    return;
  }
  if (
    selection.thinking !== parentThinking &&
    mayInvalidateCacheOnThinkingChange(
      context.modelRegistry,
      selection.model,
      parentThinking,
      selection.thinking,
    )
  ) {
    onDiagnostic(
      `Changing thinking (${parentThinking} -> ${selection.thinking}) on fork with ${selection.model.provider}/${selection.model.id} may invalidate parent prompt cache.`,
    );
  }
}

function modelInput(input: DelegateInput) {
  return {
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
    ...(input.persistent !== undefined ? { persistent: input.persistent } : {}),
  };
}

async function selectLaunchModel(
  options: PrepareLaunchOptions,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  target: Pick<Launch, "sdk" | "cwd" | "entry" | "trusted" | "agentDir" | "owner">,
) {
  const { input, context, defaultModel, defaultThinking, thinking, modelThinkingLevel } = options;
  if (sameDirectory(target.cwd, context.cwd) && target.trusted === context.isProjectTrusted()) {
    let settings: ReturnType<typeof sdk.SettingsManager.create> | undefined;
    const lookup =
      modelThinkingLevel ??
      ((provider: string, id: string) => {
        settings ??= sdk.SettingsManager.create(target.cwd, target.agentDir, {
          projectTrusted: target.trusted,
        });
        return settings.getModelThinkingLevel(provider, id);
      });
    return selectedModel(
      {
        input,
        defaultModel,
        defaultThinking,
        thinking: nativeModelThinking(context.model, thinking, lookup),
      },
      context,
      sdk,
    );
  }
  return preflight(
    target,
    {
      kind: "native",
      input: modelInput(input),
      thinking,
      ...(context.model
        ? { parent: { provider: context.model.provider, id: context.model.id } }
        : {}),
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(defaultThinking === undefined ? {} : { defaultThinking }),
    },
    options.signal,
  );
}

interface PrepareLaunchOptions {
  signal?: AbortSignal | undefined;
  input: DelegateInput;
  context: LaunchContext;
  base: string;
  owner: string;
  agentDir: string;
  thinking: ThinkingLevel;
  modelThinkingLevel?:
    | ((provider: string, modelId: string) => ThinkingLevel | undefined)
    | undefined;
  executionCwd: string;
  defaultModel?: string | undefined;
  defaultThinking?: ThinkingLevel | undefined;
  overseer?: OverseerLaunch | undefined;
  captureOwner?: () => string | undefined;
  standingRules?: string | undefined;
  onDiagnostic?: ((message: string) => void) | undefined;
}

async function launchBranch(
  { input, context }: PrepareLaunchOptions,
  sdkRoot: string,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  model: ReasoningModel,
) {
  const inherited =
    input.context === "fork" ? context.sessionManager.getBranch(input.forkEntryId) : [];
  if (input.forkEntryId !== undefined && inherited.at(-1)?.id !== input.forkEntryId) {
    throw new Error(`Unknown forkEntryId "${input.forkEntryId}" in this session.`);
  }
  if (input.persistent === true) {
    assertPersistentModel(sdk, await loadHostAI(sdkRoot), model);
  } else if (inherited.length > 0) {
    assertFixedMode(
      hasHostedDeadline(
        await loadHostAI(sdkRoot),
        model,
        sdk.buildSessionContext(inherited).messages,
      ),
    );
  }
  return inherited;
}

function validateDelegateInput(input: DelegateInput): void {
  if (input.forkEntryId !== undefined && input.context !== "fork") {
    throw new Error('forkEntryId requires context: "fork".');
  }
  assertReasoningChoice(input);
}

export async function prepareLaunch(options: PrepareLaunchOptions): Promise<Launch> {
  const { input, context, base, owner, agentDir, thinking } = options;
  validateDelegateInput(input);
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const cwd = resolveDelegatedCwd(options.executionCwd, input.cwd);
  const trusted = resolveTargetTrust(sdk, cwd, agentDir, context);
  const target = { cwd, trusted, agentDir, owner, sdk: sdkRoot, entry: runtimeEntry() };
  const selection = await selectLaunchModel(options, sdk, target);
  await RunnerPreparation.join(options.signal, target);
  const inherited = await launchBranch(options, sdkRoot, sdk, selection.model);
  reportForkCacheDiagnostics({
    input,
    context,
    parentThinking: thinking,
    selection,
    onDiagnostic: options.onDiagnostic,
  });
  options.signal?.throwIfAborted();
  const id = randomUUID();
  const directory = runDirectory(base, id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const manager = sdk.SessionManager.create(cwd, directory);
  const sessionFile = manager.getSessionFile();
  const header = manager.getHeader();
  if (sessionFile === undefined || !header) {
    throw new Error("Native session did not allocate a durable identity.");
  }
  const savedHeader = savedSessionHeader(input, header, context);
  fs.writeFileSync(
    sessionFile,
    [savedHeader, ...inherited].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    ...target,
    explicitCwd: input.cwd !== undefined,
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: input.prompt,
    context: input.context ?? "fresh",
    ...(input.context === "fork" ? { forkParentEntryId: inherited.at(-1)?.id ?? null } : {}),
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    ...ownerSnapshot(
      options.overseer,
      context.sessionManager,
      options.standingRules,
      options.captureOwner,
    ),
    ...optionalLaunchFields({
      name: input.name,
      readOnly: input.readOnly,
      persistent: input.persistent,
      overseer: options.overseer,
    }),
    createdAt: Date.now(),
  };
  write(path.join(directory, "launch.json"), launch, true);
  return launch;
}

export async function prepareHeadlessLaunch(options: {
  signal?: AbortSignal | undefined;
  input: DelegateInput;
  base: string;
  owner: string;
  agentDir: string;
  globalOverseerEnabled?: boolean | null | undefined;
  executionCwd: string;
  onDiagnostic?: ((message: string) => void) | undefined;
}): Promise<Launch> {
  const { input, base, owner, agentDir, globalOverseerEnabled } = options;
  options.signal?.throwIfAborted();
  validateDelegateInput(input);
  if (input.context === "fork") {
    throw new Error(
      'Antigravity sessions do not have a native Pi session journal to fork. Pass context: "fresh" (or omit context) when calling delegate from Antigravity.',
    );
  }
  const cwd = resolveDelegatedCwd(options.executionCwd, input.cwd);
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const trusted = resolveTargetTrust(sdk, cwd, agentDir);
  const target = { cwd, trusted, agentDir, owner, sdk: sdkRoot, entry: runtimeEntry() };
  const selection = await preflight(
    target,
    {
      kind: "headless",
      input: modelInput(input),
      base,
      ...(globalOverseerEnabled === undefined ? {} : { globalOverseerEnabled }),
    },
    options.signal,
  );
  for (const diagnostic of selection.diagnostics ?? []) {
    options.onDiagnostic?.(diagnostic);
  }
  options.signal?.throwIfAborted();
  const id = randomUUID();
  const directory = runDirectory(base, id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const manager = sdk.SessionManager.create(cwd, directory);
  const sessionFile = manager.getSessionFile();
  const header = manager.getHeader();
  if (sessionFile === undefined || !header) {
    throw new Error("Native session did not allocate a durable identity.");
  }
  fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    ...target,
    explicitCwd: input.cwd !== undefined,
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: input.prompt,
    context: "fresh",
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    ...optionalLaunchFields({
      name: input.name,
      readOnly: input.readOnly,
      persistent: input.persistent,
      overseer: selection.overseer,
    }),
    createdAt: Date.now(),
  };
  write(path.join(directory, "launch.json"), launch, true);
  return launch;
}

function residentWorker(base: string, launch: Launch) {
  const current = actor(base, launch);
  if (!current) {
    return;
  }
  const state = generation(current.directory, current);
  if (!state.ready || state.stopping) {
    return;
  }
  // Read the advertised model after readiness, never from spawn's bare claim.
  const claim = inspectActorClaim(base, launch);
  if (!possiblyLive(claim) || claim.process?.token !== current.token) {
    return;
  }
  const { cwd } = claim.process;
  if (cwd !== undefined && !sameDirectory(cwd, launch.cwd)) {
    return;
  }
  // Parking can roll back when a command arrives. Keep the legacy guard even
  // when we cannot rely on the resident's model for preflight.
  return { stable: claim.kind === "actor-live" && !state.parking, process: claim.process };
}

// The native journal is JSONL. Check the raw bytes first; only a possible deadline
// warrants a projected history in an isolated worker. Markers can straddle chunks.
const markers = [
  '"persistentDeadline"',
  '"reasoning_deadline"',
  '"providerThinkingLevel":"persistent"',
  '"hostedPersistentModels"',
];
const overlap = Math.max(...markers.map((marker) => marker.length)) - 1;

async function mayHaveDeadline(file: string, signal: AbortSignal | undefined): Promise<boolean> {
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(file, { signal })) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error("Expected native journal bytes.");
    }
    const seam = Buffer.concat([tail, chunk.subarray(0, overlap)]);
    if (markers.some((marker) => chunk.includes(marker) || seam.includes(marker))) {
      return true;
    }
    tail = (chunk.length < overlap ? seam : chunk).subarray(-overlap);
  }
  return false;
}

async function validateResident(base: string, launch: Launch): Promise<boolean> {
  const resident = residentWorker(base, launch);
  if (!resident) {
    return false;
  }
  const { cwd, trusted, model, hostedDeadline } = resident.process;
  if (launch.persistent === true && !model) {
    throw new Error(
      "The resident child has not advertised persistent mode support. Stop it and continue after it exits.",
    );
  }
  if (!resident.stable || cwd === undefined || trusted !== launch.trusted || !model) {
    return false;
  }
  assertLaunchModel(launch, model);
  if (launch.persistent === true) {
    assertPersistentModel(await loadSDK(launch.sdk), await loadHostAI(launch.sdk), model);
    return true;
  }
  if (hostedDeadline !== undefined) {
    assertFixedMode(hostedDeadline);
    return true;
  }
  return false;
}

export interface ContinuationResolution {
  readonly provider: string;
  readonly model: string;
  readonly thinking: ThinkingLevel;
  readonly persistent: boolean;
  readonly modelChanged: boolean;
}

function continuationChoice(
  base: string,
  launch: Launch,
  requested: {
    readonly model: string;
    readonly thinking?: ThinkingLevel | undefined;
    readonly persistent?: boolean | undefined;
  },
) {
  const dir = conversation(base, launch);
  const restore = parkedFile(dir) && !pendingActorReset(base, launch);
  return {
    kind: "continue" as const,
    provider: launch.provider,
    model: launch.model,
    thinking: launch.thinking,
    persistent: launch.persistent === true,
    sessionFile: launch.sessionFile,
    sessionId: launch.sessionId,
    requestedModel: requested.model,
    ...(requested.thinking === undefined ? {} : { requestedThinking: requested.thinking }),
    ...(requested.persistent === undefined ? {} : { requestedPersistent: requested.persistent }),
    ...(restore ? { parkedDir: dir } : {}),
  };
}

export async function assertContinuationMode(
  base: string,
  launch: Launch,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (await validateResident(base, launch)) {
    return;
  }
  const dir = conversation(base, launch);
  const restore = parkedFile(dir) && !pendingActorReset(base, launch);
  if (
    !restore &&
    launch.persistent !== true &&
    !(await mayHaveDeadline(launch.sessionFile, signal))
  ) {
    return;
  }
  await preflight(
    launch,
    {
      kind: "continue",
      model: launch.model,
      provider: launch.provider,
      thinking: launch.thinking,
      persistent: launch.persistent === true,
      sessionFile: launch.sessionFile,
      sessionId: launch.sessionId,
      ...(restore ? { parkedDir: dir } : {}),
    },
    signal,
  );
}

export async function resolveContinuationTarget(
  base: string,
  launch: Launch,
  requested: {
    readonly model?: string | undefined;
    readonly thinking?: ThinkingLevel | undefined;
    readonly persistent?: boolean | undefined;
  },
  signal?: AbortSignal,
): Promise<ContinuationResolution> {
  signal?.throwIfAborted();
  const { model: requestedModel } = requested;
  if (requestedModel === undefined) {
    const persistent = requested.persistent ?? launch.persistent ?? false;
    await assertContinuationMode(base, { ...launch, persistent }, signal);
    return {
      provider: launch.provider,
      model: launch.model,
      thinking: requested.thinking ?? launch.thinking,
      persistent,
      modelChanged: false,
    };
  }
  const selection = await preflight(
    launch,
    continuationChoice(base, launch, { ...requested, model: requestedModel }),
    signal,
  );
  const modelChanged =
    selection.model.provider !== launch.provider || selection.model.id !== launch.model;
  const persistent = selection.persistent ?? (modelChanged ? false : launch.persistent === true);
  if (!modelChanged) {
    await validateResident(base, {
      ...launch,
      provider: selection.model.provider,
      model: selection.model.id,
      persistent,
    });
  }
  return {
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    persistent,
    modelChanged,
  };
}
