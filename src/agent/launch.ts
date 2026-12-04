import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { overseerLiveStateSchema, type Launch, type OverseerLaunch } from "./contracts.ts";
import type { DelegateInput } from "./tool-schemas.ts";
import { loadSDK, packageRoot, runtimeEntry } from "./host.ts";
import {
  OVERSEER_STATE_FILE,
  captureOwnerContext,
  overseerFromSettings,
  prepareOverseerFromState,
} from "./overseer.ts";
import { read, runDirectory, write } from "./storage.ts";
import { isRecord } from "../shared/unknown.ts";

export interface LaunchContext {
  readonly cwd: string;
  readonly isProjectTrusted: () => boolean;
  readonly model: ExtensionContext["model"];
  readonly modelRegistry: Pick<
    ExtensionContext["modelRegistry"],
    "find" | "getAll" | "getAvailable"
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
    return { model: resolved.model, suffix: resolved.thinkingLevel };
  }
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
    if (!context.model) {
      throw new Error("No selected model; no fallback was used.");
    }
    return { model: context.model, thinking: selectedThinking(input.thinking, thinking) };
  }
  const resolved = resolveExplicitModel(input.model, context.modelRegistry, sdk);
  return {
    model: resolved.model,
    thinking: selectedThinking(input.thinking, thinking, resolved.suffix),
  };
}

function unattachedTrust(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  cwd: string,
  agentDir: string,
): boolean {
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

function targetTrust(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  cwd: string,
  context: LaunchContext,
  agentDir: string,
): boolean {
  if (fs.realpathSync(cwd) === fs.realpathSync(context.cwd)) {
    return context.isProjectTrusted();
  }
  return unattachedTrust(sdk, cwd, agentDir);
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
  ownerContext?: string | undefined;
  overseer?: OverseerLaunch | undefined;
}) {
  return {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.readOnly === true ? { readOnly: true } : {}),
    ...(options.ownerContext !== undefined ? { ownerContext: options.ownerContext } : {}),
    ...(options.overseer !== undefined ? { overseer: options.overseer } : {}),
  };
}

export async function prepareLaunch(options: {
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
}): Promise<Launch> {
  const { input, context, base, owner, agentDir, thinking } = options;
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const cwd = path.resolve(options.executionCwd, input.cwd ?? ".");
  if (!fs.statSync(cwd).isDirectory()) {
    throw new Error("Delegation cwd is not a directory.");
  }
  const selection = selectedModel(
    {
      input,
      defaultModel: options.defaultModel,
      defaultThinking: options.defaultThinking,
      thinking,
    },
    context,
    sdk,
  );
  const trusted = targetTrust(sdk, cwd, context, agentDir);
  const id = randomUUID();
  const directory = runDirectory(base, id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const manager = sdk.SessionManager.create(cwd, directory);
  const sessionFile = manager.getSessionFile();
  const header = manager.getHeader();
  if (sessionFile === undefined || !header) {
    throw new Error("Native session did not allocate a durable identity.");
  }
  const inherited = input.context === "fork" ? context.sessionManager.getBranch() : [];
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
    agentDir,
    sdk: sdkRoot,
    entry: runtimeEntry(),
    sessionFile,
    sessionId: manager.getSessionId(),
    prompt: input.prompt,
    context: input.context ?? "fresh",
    provider: selection.model.provider,
    model: selection.model.id,
    thinking: selection.thinking,
    trusted,
    ...optionalLaunchFields({
      name: input.name,
      readOnly: input.readOnly,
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
      : { ...fromSettings, enabled: live.enabled, judge: live.judge },
  );
}

type SessionServices = Awaited<
  ReturnType<Awaited<ReturnType<typeof loadSDK>>["createAgentSessionServices"]>
>;

// In published @earendil-works/pi-coding-agent@1.8.0 (earendil-works/pi#8810; fixed in
// fitchmultz/pi `agent-session-services.ts:178`), `createAgentSessionServices` registers pending
// extension providers (`dist/core/agent-session-services.js:70-111`), and each registration fires
// an unawaited `void this.refresh(...)` (`dist/core/model-runtime.js:654,693`) that can bump
// `availabilityRefreshSeq` (`model-runtime.js:199,216,231`) before the awaited refresh commits
// `snapshot.configuredProviders`. `ModelRuntime.refresh` records rather than rethrows unrelated
// provider availability errors (`model-runtime.js:637-641`).
async function refreshDefaultProviderIfPending(services: SessionServices): Promise<void> {
  const defaultProvider = services.settingsManager.getDefaultProvider();
  const defaultModel = services.settingsManager.getDefaultModel();
  if (defaultProvider === undefined || defaultModel === undefined) {
    return;
  }
  if (
    services.modelRuntime.getModel(defaultProvider, defaultModel) !== undefined &&
    !services.modelRuntime.hasConfiguredAuth(defaultProvider)
  ) {
    await services.modelRuntime.refresh({ providers: [defaultProvider], allowNetwork: false });
  }
}

async function runHeadlessProbe(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  services: SessionServices,
) {
  const probe = await sdk.createAgentSessionFromServices({
    services,
    sessionManager: sdk.SessionManager.inMemory(services.cwd),
    noTools: "all",
  });
  try {
    // Agent initializes missing models to DEFAULT_MODEL ("unknown"/"unknown",
    // @earendil-works/pi-agent-core dist/agent.js:18-40); verify against ModelRuntime.
    const candidate = probe.session.model;
    const model =
      candidate === undefined
        ? undefined
        : services.modelRuntime.getModel(candidate.provider, candidate.id);
    return { model, thinking: probe.session.thinkingLevel };
  } finally {
    probe.session.dispose();
  }
}

async function probeHeadlessDefaultModel(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  services: SessionServices,
  input: DelegateInput,
  modelRegistry: ModelRegistryView,
) {
  await refreshDefaultProviderIfPending(services);
  let probed = await runHeadlessProbe(sdk, services);
  if (probed.model === undefined) {
    // One refresh after the synchronous extension-registration batch settles any stale snapshot
    // left behind when `createAgentSessionServices`'s single awaited refresh lost `availabilityRefreshSeq`.
    await services.modelRuntime.refresh({ allowNetwork: false });
    probed = await runHeadlessProbe(sdk, services);
  }
  return selectedModel(
    { input, thinking: probed.thinking },
    { model: probed.model, modelRegistry },
    sdk,
  );
}

async function resolveHeadlessSelection(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  services: SessionServices,
  input: DelegateInput,
  prepared: ReturnType<typeof prepareOverseerFromState>,
) {
  const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
  const fallbackThinking = services.settingsManager.getDefaultThinkingLevel() ?? "medium";
  if (input.model !== undefined || prepared.defaultModel !== undefined) {
    const chosen = selectedModel(
      {
        input,
        defaultModel: prepared.defaultModel,
        defaultThinking: prepared.defaultThinking,
        thinking: fallbackThinking,
      },
      { model: undefined, modelRegistry },
      sdk,
    );
    const perModel = services.settingsManager.getModelThinkingLevel(
      chosen.model.provider,
      chosen.model.id,
    );
    const explicit = input.thinking !== undefined || chosen.thinking !== fallbackThinking;
    return {
      model: chosen.model,
      thinking: explicit ? chosen.thinking : (perModel ?? fallbackThinking),
    };
  }
  return probeHeadlessDefaultModel(sdk, services, input, modelRegistry);
}

export async function prepareHeadlessLaunch(options: {
  input: DelegateInput;
  base: string;
  owner: string;
  agentDir: string;
  executionCwd: string;
}): Promise<Launch> {
  const { input, base, owner, agentDir } = options;
  if (input.context === "fork") {
    throw new Error(
      'Antigravity sessions do not have a native Pi session journal to fork. Pass context: "fresh" (or omit context) when calling delegate from Antigravity.',
    );
  }
  const cwd = path.resolve(options.executionCwd, input.cwd ?? ".");
  if (fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error("Delegation cwd is not a directory.");
  }
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  const trusted = unattachedTrust(sdk, cwd, agentDir);
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
  const services = await sdk.createAgentSessionServices({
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
  let selection: Awaited<ReturnType<typeof resolveHeadlessSelection>>;
  const prepared = resolveHeadlessOverseer(base, settingsManager.getSettings());
  try {
    const extensionErrors = services.resourceLoader.getExtensions().errors;
    if (extensionErrors.length > 0) {
      throw new Error(`Extension load failed: ${JSON.stringify(extensionErrors)}`);
    }
    const serviceErrors = services.diagnostics.filter((diag) => diag.type === "error");
    if (serviceErrors.length > 0) {
      throw new Error(`Extension registration failed: ${JSON.stringify(serviceErrors)}`);
    }
    selection = await resolveHeadlessSelection(sdk, services, input, prepared);
  } finally {
    await services.modelRuntime.settleCredentialWrites();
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
      overseer: prepared.overseer,
    }),
    createdAt: Date.now(),
  };
  write(path.join(directory, "launch.json"), launch, true);
  return launch;
}
