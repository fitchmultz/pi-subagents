import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { overseerLiveStateSchema, type Launch, type OverseerLaunch } from "./contracts.ts";
import type { DelegateInput } from "./tool-schemas.ts";
import { loadHostAI, loadSDK, packageRoot, runtimeEntry } from "./host.ts";
import { assertFixedHistory, assertPersistentModel, assertReasoningChoice } from "./persistent.ts";
import { generation } from "./generation.ts";
import { inspectActorClaim } from "./process.ts";
import { resolveDelegatedCwd, sameDirectory } from "./cwd.ts";
import {
  OVERSEER_STATE_FILE,
  captureOwnerContext,
  overseerFromSettings,
  prepareOverseerFromState,
  splitModelSpec,
} from "./overseer.ts";
import { conversation, read, runDirectory, write } from "./storage.ts";
import { isRecord, recordAt } from "../shared/unknown.ts";

export interface LaunchContext {
  readonly cwd: string;
  readonly isProjectTrusted: () => boolean;
  readonly model: ExtensionContext["model"];
  readonly modelRegistry: Pick<
    ExtensionContext["modelRegistry"],
    "find" | "getAll" | "getAvailable" | "isUsingOAuth"
  >;
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getSessionId" | "getSessionFile" | "getHeader" | "getBranch"
  >;
}

type ModelRegistryView = LaunchContext["modelRegistry"];

function selectedThinking(
  requested: ThinkingLevel | undefined,
  inherited: ThinkingLevel,
  suffix?: ThinkingLevel,
): ThinkingLevel {
  if (requested !== undefined && suffix !== undefined && requested !== suffix) {
    throw new Error("thinking conflicts with the model's thinking suffix.");
  }
  return suffix ?? requested ?? inherited;
}

function isPlaceholderModel(model: ExtensionContext["model"]): boolean {
  return (
    model !== undefined &&
    model.provider === "unknown" &&
    model.id === "unknown" &&
    model.api === "unknown"
  );
}

function modelRecoveryHint(registry: LaunchContext["modelRegistry"], provider: string): string {
  const available = registry.getAvailable();
  const sameProvider = available.filter((model) => model.provider === provider);
  const suggestions = (sameProvider.length > 0 ? sameProvider : available)
    .slice(0, 6)
    .map((model) => `${model.provider}/${model.id}`);
  const inherit = "Omit model to inherit the session or Overseer default.";
  return suggestions.length > 0
    ? `${inherit} Available models: ${suggestions.join(", ")}.`
    : inherit;
}

function resolveExplicitModel(
  spec: string,
  registry: ModelRegistryView,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  persistent = false,
) {
  const slash = spec.indexOf("/");
  if (slash < 1) {
    throw new Error("model must be an exact provider/model ID.");
  }
  const provider = spec.slice(0, slash);
  const rest = spec.slice(slash + 1);
  const direct = registry.find(provider, rest);
  if (direct) {
    return { model: direct, suffix: undefined };
  }
  if (typeof sdk.resolveModelReference === "function") {
    const resolved = sdk.resolveModelReference(
      { text: spec, provider, thinkingSuffix: "strict", fuzzy: false },
      registry.getAll(),
      () => true,
    );
    if (resolved.status !== "resolved") {
      throw new Error(
        `Model ${spec} is unavailable; no fallback was used. ${modelRecoveryHint(registry, provider)}`,
      );
    }
    assertReasoningChoice({ persistent, thinking: resolved.thinkingLevel });
    return { model: resolved.model, suffix: resolved.thinkingLevel };
  }
  // Only diagnose a contradictory request here; never resolve a suffix without Pi.
  assertReasoningChoice({ persistent, thinking: splitModelSpec(spec).defaultThinking });
  throw new Error(
    `Model ${spec} is unavailable; no fallback was used. ${modelRecoveryHint(registry, provider)} This host supports literal IDs only. If you intended a thinking suffix, update Pi for native thinking-suffix support.`,
  );
}

function selectedModel(
  options: {
    input: DelegateInput;
    defaultModel?: string | undefined;
    defaultThinking?: ThinkingLevel | undefined;
    thinking: ThinkingLevel;
  },
  context: Pick<LaunchContext, "model" | "modelRegistry">,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
) {
  const { input, defaultModel, defaultThinking, thinking } = options;
  if (input.model === undefined) {
    if (defaultModel !== undefined) {
      const resolved = resolveExplicitModel(defaultModel, context.modelRegistry, sdk);
      return {
        model: resolved.model,
        thinking: input.thinking ?? resolved.suffix ?? defaultThinking ?? thinking,
      };
    }
    if (!context.model || isPlaceholderModel(context.model)) {
      throw new Error("No selected model; no fallback was used.");
    }
    return { model: context.model, thinking: selectedThinking(input.thinking, thinking) };
  }
  const resolved = resolveExplicitModel(input.model, context.modelRegistry, sdk, input.persistent);
  return {
    model: resolved.model,
    thinking: selectedThinking(input.thinking, thinking, resolved.suffix),
  };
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
  ownerContext?: string | undefined;
  overseer?: OverseerLaunch | undefined;
}) {
  return {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.persistent === true ? { persistent: true } : {}),
    ...(options.ownerContext !== undefined ? { ownerContext: options.ownerContext } : {}),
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
  readonly selection: ReturnType<typeof selectedModel>;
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

async function selectLaunchModel(
  options: PrepareLaunchOptions,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  cwd: string,
  trusted: boolean,
) {
  const { input, context, agentDir } = options;
  if (input.persistent !== true || sameDirectory(cwd, context.cwd)) {
    return selectedModel(options, context, sdk);
  }
  // A trusted target project can register a model that does not exist in the main.
  const services = await headlessServices(sdk, cwd, agentDir, trusted);
  try {
    const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
    const model = context.model && modelRegistry.find(context.model.provider, context.model.id);
    return selectedModel(options, { model, modelRegistry }, sdk);
  } finally {
    await services.modelRuntime.settleCredentialWrites();
  }
}

interface PrepareLaunchOptions {
  input: DelegateInput;
  context: LaunchContext;
  base: string;
  owner: string;
  agentDir: string;
  thinking: ThinkingLevel;
  executionCwd: string;
  defaultModel?: string | undefined;
  defaultThinking?: ThinkingLevel | undefined;
  overseer?: OverseerLaunch | undefined;
  onDiagnostic?: ((message: string) => void) | undefined;
}

async function launchBranch(
  { input, context }: PrepareLaunchOptions,
  sdkRoot: string,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  model: NonNullable<LaunchContext["model"]>,
) {
  const inherited = input.context === "fork" ? context.sessionManager.getBranch() : [];
  if (input.persistent === true) {
    assertPersistentModel(sdk, await loadHostAI(sdkRoot), model);
  } else if (inherited.length > 0) {
    assertFixedHistory(
      await loadHostAI(sdkRoot),
      model,
      sdk.buildSessionContext(inherited).messages,
    );
  }
  return inherited;
}

export async function prepareLaunch(options: PrepareLaunchOptions): Promise<Launch> {
  const { input, context, base, owner, agentDir, thinking } = options;
  assertReasoningChoice(input);
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const cwd = resolveDelegatedCwd(options.executionCwd, input.cwd);
  const trusted = resolveTargetTrust(sdk, cwd, agentDir, context);
  const selection = await selectLaunchModel(options, sdk, cwd, trusted);
  const inherited = await launchBranch(options, sdkRoot, sdk, selection.model);
  reportForkCacheDiagnostics({
    input,
    context,
    parentThinking: thinking,
    selection,
    onDiagnostic: options.onDiagnostic,
  });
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
  const ownerContext =
    options.overseer?.enabled === true ? captureOwnerContext(context.sessionManager) : undefined;
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd,
    explicitCwd: input.cwd !== undefined,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: input.prompt,
    context: input.context ?? "fresh",
    ...(input.context === "fork" ? { forkParentEntryId: inherited.at(-1)?.id ?? null } : {}),
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    trusted,
    ...optionalLaunchFields({
      name: input.name,
      readOnly: input.readOnly,
      persistent: input.persistent,
      ownerContext,
      overseer: options.overseer,
    }),
    createdAt: Date.now(),
  };
  write(path.join(directory, "launch.json"), launch, true);
  return launch;
}

function resolveHeadlessOverseer(base: string, rawSettings: unknown) {
  const fromSettings = overseerFromSettings(isRecord(rawSettings) ? rawSettings : undefined);
  const live = read(path.join(base, OVERSEER_STATE_FILE), overseerLiveStateSchema);
  return prepareOverseerFromState(
    live === undefined
      ? fromSettings
      : {
          ...fromSettings,
          enabled: live.enabled,
          judge: live.judge,
          structuralCheckpoints: live.structuralCheckpoints ?? fromSettings.structuralCheckpoints,
        },
  );
}

type HeadlessServices = Awaited<
  ReturnType<Awaited<ReturnType<typeof loadSDK>>["createAgentSessionServices"]>
>;

function collectHeadlessDiagnostics(
  services: HeadlessServices,
  refreshErrors?: ReadonlyMap<string, Error>,
): string[] {
  const seen = new Set<string>();
  const add = (text: string) => {
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      seen.add(trimmed);
    }
  };
  for (const diagnostic of services.diagnostics) {
    add(diagnostic.message);
  }
  if (refreshErrors !== undefined) {
    for (const [providerId, error] of refreshErrors) {
      add(`Provider "${providerId}": ${error.message}`);
    }
  }
  const runtimeError = services.modelRuntime.getError();
  if (runtimeError !== undefined) {
    for (const part of runtimeError.split("\n\n")) {
      add(part);
    }
  }
  return [...seen];
}

function withHeadlessDiagnostics(error: unknown, diagnostics: readonly string[]): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  const missing = diagnostics.filter((item) => !base.message.includes(item));
  if (missing.length === 0) {
    return base;
  }
  return new Error(`${base.message} ${missing.join(" ")}`, { cause: base });
}

function resolveExplicitHeadlessSelection(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  services: HeadlessServices,
  input: DelegateInput,
  prepared: ReturnType<typeof prepareOverseerFromState>,
) {
  const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
  const fallbackThinking = services.settingsManager.getDefaultThinkingLevel() ?? "medium";
  const diagnostics = collectHeadlessDiagnostics(services);
  let chosen: ReturnType<typeof selectedModel>;
  try {
    chosen = selectedModel(
      {
        input,
        defaultModel: prepared.defaultModel,
        defaultThinking: prepared.defaultThinking,
        thinking: fallbackThinking,
      },
      { model: undefined, modelRegistry },
      sdk,
    );
  } catch (error) {
    throw withHeadlessDiagnostics(error, diagnostics);
  }
  const perModel = services.settingsManager.getModelThinkingLevel(
    chosen.model.provider,
    chosen.model.id,
  );
  const explicit = input.thinking !== undefined || chosen.thinking !== fallbackThinking;
  return {
    model: chosen.model,
    thinking: explicit ? chosen.thinking : (perModel ?? fallbackThinking),
    diagnostics,
  };
}

async function resolveHeadlessSelection(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  services: HeadlessServices,
  input: DelegateInput,
  prepared: ReturnType<typeof prepareOverseerFromState>,
) {
  if (input.model !== undefined || prepared.defaultModel !== undefined) {
    return resolveExplicitHeadlessSelection(sdk, services, input, prepared);
  }
  const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
  const registeredProviders = services.modelRuntime.getRegisteredProviderIds();
  const refreshed =
    registeredProviders.length > 0
      ? await services.modelRuntime.refresh({
          allowNetwork: false,
          providers: [...registeredProviders],
        })
      : undefined;
  const diagnostics = collectHeadlessDiagnostics(services, refreshed?.errors);
  const probe = await sdk.createAgentSessionFromServices({
    services,
    sessionManager: sdk.SessionManager.inMemory(services.cwd),
    noTools: "all",
  });
  try {
    const chosen = selectedModel(
      { input, thinking: probe.session.thinkingLevel },
      { model: probe.session.model, modelRegistry },
      sdk,
    );
    return { ...chosen, diagnostics };
  } catch (error) {
    throw withHeadlessDiagnostics(error, diagnostics);
  } finally {
    probe.session.dispose();
  }
}

export async function prepareHeadlessLaunch(options: {
  input: DelegateInput;
  base: string;
  owner: string;
  agentDir: string;
  executionCwd: string;
  onDiagnostic?: ((message: string) => void) | undefined;
}): Promise<Launch> {
  const { input, base, owner, agentDir } = options;
  assertReasoningChoice(input);
  if (input.context === "fork") {
    throw new Error(
      'Antigravity sessions do not have a native Pi session journal to fork. Pass context: "fresh" (or omit context) when calling delegate from Antigravity.',
    );
  }
  const cwd = resolveDelegatedCwd(options.executionCwd, input.cwd);
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const trusted = resolveTargetTrust(sdk, cwd, agentDir);
  const services = await headlessServices(sdk, cwd, agentDir, trusted);
  let selection: Awaited<ReturnType<typeof resolveHeadlessSelection>>;
  const prepared = resolveHeadlessOverseer(base, services.settingsManager.getSettings());
  try {
    selection = await resolveHeadlessSelection(sdk, services, input, prepared);
    if (input.persistent === true) {
      assertPersistentModel(sdk, await loadHostAI(sdkRoot), selection.model);
    }
  } finally {
    await services.modelRuntime.settleCredentialWrites();
  }
  for (const diagnostic of selection.diagnostics) {
    options.onDiagnostic?.(diagnostic);
  }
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
    owner,
    cwd,
    explicitCwd: input.cwd !== undefined,
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: input.prompt,
    context: "fresh",
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    trusted,
    ...optionalLaunchFields({
      name: input.name,
      readOnly: input.readOnly,
      persistent: input.persistent,
      overseer: prepared.overseer,
    }),
    createdAt: Date.now(),
  };
  write(path.join(directory, "launch.json"), launch, true);
  return launch;
}

function headlessServices(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  cwd: string,
  agentDir: string,
  trusted: boolean,
) {
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
  return sdk.createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
}

function residentModel(base: string, launch: Launch) {
  const claim = inspectActorClaim(base, launch);
  if (claim.kind !== "actor-live") {
    return;
  }
  const { cwd, trusted, model } = claim.process;
  if (cwd === undefined || !sameDirectory(cwd, launch.cwd) || trusted !== launch.trusted) {
    return;
  }
  const state = generation(conversation(base, launch), claim.process);
  return state.ready && !state.stopping && !state.parking ? model : undefined;
}

async function continuationModel(
  base: string,
  launch: Launch,
  sdk: Awaited<ReturnType<typeof loadSDK>>,
) {
  const resident = residentModel(base, launch);
  if (resident) {
    if (resident.provider !== launch.provider || resident.id !== launch.model) {
      throw new Error("Continuation model snapshot changed unexpectedly.");
    }
    return resident;
  }
  const services = await headlessServices(sdk, launch.cwd, launch.agentDir, launch.trusted);
  try {
    const model = services.modelRuntime.getModel(launch.provider, launch.model);
    if (!model) {
      throw new Error(
        `Saved model ${launch.provider}/${launch.model} is unavailable; no fallback was used.`,
      );
    }
    return model;
  } finally {
    await services.modelRuntime.settleCredentialWrites();
  }
}

export async function assertContinuationMode(base: string, launch: Launch): Promise<void> {
  const sdk = await loadSDK(launch.sdk);
  if (launch.persistent === true) {
    const model = await continuationModel(base, launch, sdk);
    assertPersistentModel(sdk, await loadHostAI(launch.sdk), model);
    return;
  }
  // Opening a SessionManager can migrate the journal. Preflight must be read-only.
  const entries = sdk.parseSessionEntries(await fs.promises.readFile(launch.sessionFile, "utf8"));
  const { messages } = sdk.buildSessionContext(entries.filter((entry) => entry.type !== "session"));
  if (
    messages.some(
      (message) =>
        message.role === "assistant" &&
        (Reflect.has(message, "persistentDeadline") ||
          Reflect.has(message, "openaiResponsesReplay")),
    )
  ) {
    const model = await continuationModel(base, launch, sdk);
    assertFixedHistory(await loadHostAI(launch.sdk), model, messages);
  }
}
