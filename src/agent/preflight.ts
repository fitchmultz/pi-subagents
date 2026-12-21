import * as fs from "node:fs";
import * as path from "node:path";
import { fork } from "node:child_process";
import { Console } from "node:console";
import { addAbortListener, once } from "node:events";
import { Writable } from "node:stream";
import { format } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  arr,
  bool,
  lit,
  nullable,
  obj,
  opt,
  str,
  union,
  type Static,
} from "@earendil-works/pi-schema";
import { assertValid } from "../shared/schema.ts";
import { resolveRuntimeModulePath } from "../shared/runtime-module-path.ts";
import { isRecord } from "../shared/unknown.ts";
import { trySignalChildTree } from "../shared/post-exit-stdio-guard.ts";
import { childEnvironment, RunnerPreparation } from "./actor-spawn.ts";
import {
  overseerLaunchSchema,
  overseerLiveStateSchema,
  reasoningModelSchema,
  thinkingSchema,
  type Launch,
} from "./contracts.ts";
import {
  errorText,
  loadHostAI,
  selectWorkerSDK,
  type WorkerSDK,
  type WorkingState,
} from "./host.ts";
import {
  OVERSEER_STATE_FILE,
  overseerFromSettings,
  prepareOverseerFromState,
  readGlobalOverseerEnabled,
  splitModelSpec,
} from "./overseer.ts";
import {
  assertFixedMode,
  assertLaunchModel,
  assertPersistentModel,
  assertReasoningChoice,
  hasHostedDeadline,
  reasoningSnapshot,
} from "./persistent.ts";
import { read, runDirectory } from "./storage.ts";

const modelInput = obj({
  model: opt(str()),
  thinking: opt(thinkingSchema),
  persistent: opt(bool()),
});
type ModelInput = Static<typeof modelInput>;
const requestSchema = obj({
  cwd: str(),
  agentDir: str(),
  sdk: str(),
  entry: str(),
  trusted: bool(),
  choice: union([
    obj({
      kind: lit("native"),
      input: modelInput,
      thinking: thinkingSchema,
      defaultModel: opt(str()),
      defaultThinking: opt(thinkingSchema),
      parent: opt(obj({ provider: str(), id: str() })),
    }),
    obj({
      kind: lit("headless"),
      input: modelInput,
      base: str(),
      globalOverseerEnabled: opt(nullable(bool())),
    }),
    obj({
      kind: lit("continue"),
      provider: str(),
      model: str(),
      thinking: thinkingSchema,
      persistent: bool(),
      sessionFile: str(),
      sessionId: str(),
      parkedDir: opt(str()),
      requestedModel: opt(str()),
      requestedThinking: opt(thinkingSchema),
      requestedPersistent: opt(bool()),
    }),
  ]),
});
type Request = Static<typeof requestSchema>;
const selectionSchema = obj({
  model: reasoningModelSchema,
  thinking: thinkingSchema,
  persistent: opt(bool()),
  diagnostics: opt(arr(str())),
  overseer: opt(overseerLaunchSchema),
});
type Selection = Static<typeof selectionSchema>;
const replySchema = union([selectionSchema, obj({ error: str() })]);

/** Factories can read relative files, mutate globals or log to stdout. Only IPC carries the verdict. */
export async function preflight(
  target: Pick<Launch, "cwd" | "agentDir" | "sdk" | "entry" | "owner" | "trusted">,
  choice: Request["choice"],
  signal: AbortSignal | undefined,
): Promise<Selection> {
  signal?.throwIfAborted();
  const { cwd, agentDir, sdk, entry, trusted } = target;
  const env = childEnvironment(target);
  if (choice.kind === "headless") {
    // Both upstream Pi (a48e3bd958) and Fitch Pi suppress initial-model catalog
    // network discovery only when PI_OFFLINE is set in the isolated worker env.
    env.PI_OFFLINE = "1";
  }
  const candidate =
    choice.kind === "headless" ? undefined : await RunnerPreparation.validate(signal, cwd, env);
  const worker =
    candidate ??
    fork(resolveRuntimeModulePath(import.meta.url, "./preflight"), {
      cwd,
      signal,
      killSignal: "SIGKILL",
      env,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  using _abort =
    candidate && signal
      ? addAbortListener(signal, () => trySignalChildTree(candidate, "SIGKILL"))
      : undefined;
  const reply = await new Promise<unknown>((resolve, reject) => {
    let message: unknown;
    worker.once("error", reject);
    worker.once("message", (value: unknown) => {
      message = value;
      if (candidate) {
        resolve(value);
      }
    });
    worker.once("close", (code, exitSignal) => {
      if (signal?.aborted === true) {
        reject(new DOMException("Child model preflight aborted.", "AbortError"));
      } else if (code === 0 && message !== undefined) {
        resolve(message);
      } else {
        reject(
          new Error(
            `Child model preflight exited without a verdict (${exitSignal ?? String(code)}).`,
          ),
        );
      }
    });
    worker.send({ cwd, agentDir, sdk, entry, trusted, choice } satisfies Request);
  });
  assertValid(replySchema, reply);
  if ("error" in reply) {
    throw new Error(reply.error);
  }
  return reply;
}

export interface ModelContext {
  readonly model: ExtensionContext["model"];
  readonly modelRegistry: Pick<
    ExtensionContext["modelRegistry"],
    "find" | "getAll" | "getAvailable" | "isUsingOAuth"
  >;
}
type ModelRegistryView = ModelContext["modelRegistry"];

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

function modelRecoveryHint(registry: ModelRegistryView, provider: string): string {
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
  sdk: WorkerSDK,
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

function sameModel(
  left: { readonly provider: string; readonly id: string } | undefined,
  right: { readonly provider: string; readonly id: string },
): boolean {
  return left !== undefined && left.provider === right.provider && left.id === right.id;
}

export function nativeModelThinking(
  parent: { readonly provider: string; readonly id: string } | undefined,
  parentThinking: ThinkingLevel,
  lookup: (provider: string, modelId: string) => ThinkingLevel | undefined,
): (model: NonNullable<ModelContext["model"]>) => ThinkingLevel {
  return (model) =>
    sameModel(parent, model)
      ? parentThinking
      : (lookup(model.provider, model.id) ?? parentThinking);
}

export function selectedModel(
  options: {
    input: ModelInput;
    defaultModel?: string | undefined;
    defaultThinking?: ThinkingLevel | undefined;
    thinking: ThinkingLevel | ((model: NonNullable<ModelContext["model"]>) => ThinkingLevel);
  },
  context: ModelContext,
  sdk: WorkerSDK,
): { model: NonNullable<ModelContext["model"]>; thinking: ThinkingLevel } {
  const { input, defaultModel, defaultThinking, thinking } = options;
  const inherited = (model: NonNullable<ModelContext["model"]>) =>
    typeof thinking === "function" ? thinking(model) : thinking;
  if (input.model === undefined) {
    if (defaultModel !== undefined) {
      const resolved = resolveExplicitModel(defaultModel, context.modelRegistry, sdk);
      return {
        model: resolved.model,
        thinking: input.thinking ?? resolved.suffix ?? defaultThinking ?? inherited(resolved.model),
      };
    }
    if (!context.model || isPlaceholderModel(context.model)) {
      throw new Error("No selected model; no fallback was used.");
    }
    return { model: context.model, thinking: input.thinking ?? inherited(context.model) };
  }
  const resolved = resolveExplicitModel(input.model, context.modelRegistry, sdk, input.persistent);
  return {
    model: resolved.model,
    thinking: selectedThinking(input.thinking, inherited(resolved.model), resolved.suffix),
  };
}

function resolveHeadlessOverseer(
  base: string,
  agentDir: string,
  rawSettings: unknown,
  // A null snapshot means the owner started without an override.
  globalOverseerEnabled: boolean | null | undefined = readGlobalOverseerEnabled(agentDir),
) {
  const fromSettings = overseerFromSettings(
    isRecord(rawSettings) ? rawSettings : undefined,
    false,
    globalOverseerEnabled ?? undefined,
  );
  const live = read(path.join(base, OVERSEER_STATE_FILE), overseerLiveStateSchema);
  return prepareOverseerFromState(
    live === undefined
      ? fromSettings
      : {
          ...fromSettings,
          enabled: live.enabled,
          judge: live.reviewer ?? live.judge,
          structuralCheckpoints: live.structuralCheckpoints ?? fromSettings.structuralCheckpoints,
        },
  );
}

type HeadlessServices = Awaited<ReturnType<WorkerSDK["createAgentSessionServices"]>>;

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
  sdk: WorkerSDK,
  services: HeadlessServices,
  input: ModelInput,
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
        thinking: (model) =>
          services.settingsManager.getModelThinkingLevel(model.provider, model.id) ??
          fallbackThinking,
      },
      { model: undefined, modelRegistry },
      sdk,
    );
  } catch (error) {
    throw withHeadlessDiagnostics(error, diagnostics);
  }
  return { ...chosen, diagnostics };
}

async function resolveHeadlessSelection(
  sdk: WorkerSDK,
  services: HeadlessServices,
  input: ModelInput,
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
    await Promise.try(probe.session.dispose.bind(probe.session));
  }
}

function continuationFallbackThinking(
  settings: HeadlessServices["settingsManager"],
  choice: Extract<Request["choice"], { kind: "continue" }>,
  model: { readonly provider: string; readonly id: string },
  options: { readonly modelChanged: boolean; readonly suffix: ThinkingLevel | undefined },
): ThinkingLevel {
  if (
    !options.modelChanged ||
    choice.requestedThinking !== undefined ||
    options.suffix !== undefined
  ) {
    return choice.thinking;
  }
  return settings.getModelThinkingLevel(model.provider, model.id) ?? choice.thinking;
}

function resolveRequestedContinuation(input: {
  readonly sdk: WorkerSDK;
  readonly services: HeadlessServices;
  readonly choice: Extract<Request["choice"], { kind: "continue" }>;
  readonly requestedModel: string;
  readonly saved: WorkingState | undefined;
}) {
  const { sdk, services, choice, requestedModel, saved } = input;
  const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
  const resolved = resolveExplicitModel(
    requestedModel,
    modelRegistry,
    sdk,
    choice.requestedPersistent === true,
  );
  const { model, suffix } = resolved;
  const modelChanged = model.provider !== choice.provider || model.id !== choice.model;
  if (saved && !modelChanged) {
    assertLaunchModel(choice, saved.model);
  }
  const inheritedPersistent = modelChanged ? false : choice.persistent;
  assertReasoningChoice(
    { persistent: choice.requestedPersistent, thinking: choice.requestedThinking ?? suffix },
    inheritedPersistent,
  );
  const fallback = continuationFallbackThinking(services.settingsManager, choice, model, {
    modelChanged,
    suffix,
  });
  return {
    model,
    saved: modelChanged ? undefined : saved,
    thinking: selectedThinking(choice.requestedThinking, fallback, suffix),
    persistent: choice.requestedPersistent ?? inheritedPersistent,
  };
}

async function assertContinuationReasoning(
  host: { readonly sdk: WorkerSDK; readonly ai: object },
  choice: Extract<Request["choice"], { kind: "continue" }>,
  target: { readonly model: NonNullable<ModelContext["model"]>; readonly persistent: boolean },
  saved: WorkingState | undefined,
): Promise<void> {
  if (target.persistent) {
    assertPersistentModel(host.sdk, host.ai, target.model);
    return;
  }
  // Opening a SessionManager here could migrate the journal. Keep the probe read-only.
  const entries =
    saved?.entries ??
    host.sdk.parseSessionEntries(await fs.promises.readFile(choice.sessionFile, "utf8"));
  const { messages } = host.sdk.buildSessionContext(
    entries.filter((entry) => entry.type !== "session"),
    saved?.leafId,
  );
  assertFixedMode(hasHostedDeadline(host.ai, target.model, messages));
}

async function resolveContinuation(
  host: { readonly sdk: WorkerSDK; readonly ai: object },
  services: HeadlessServices,
  choice: Extract<Request["choice"], { kind: "continue" }>,
  saved: WorkingState | undefined,
): Promise<Selection> {
  const { requestedModel } = choice;
  const resolved =
    requestedModel === undefined
      ? undefined
      : resolveRequestedContinuation({ sdk: host.sdk, services, choice, requestedModel, saved });
  const model = resolved?.model ?? services.modelRuntime.getModel(choice.provider, choice.model);
  if (!model) {
    throw new Error(
      `Saved model ${choice.provider}/${choice.model} is unavailable; no fallback was used.`,
    );
  }
  const thinking = resolved?.thinking ?? choice.thinking;
  const persistent = resolved?.persistent ?? choice.persistent;
  const deadlineSaved = resolved === undefined ? saved : resolved.saved;
  await assertContinuationReasoning(host, choice, { model, persistent }, deadlineSaved);
  return { model: reasoningSnapshot(model), thinking, persistent };
}

async function resolveChoice(
  sdk: WorkerSDK,
  services: HeadlessServices,
  request: Request,
  saved: WorkingState | undefined,
): Promise<Selection> {
  const { choice } = request;
  if (choice.kind === "continue") {
    return resolveContinuation({ sdk, ai: await loadHostAI(request.sdk) }, services, choice, saved);
  }
  if (choice.kind === "headless") {
    const prepared = resolveHeadlessOverseer(
      choice.base,
      request.agentDir,
      services.settingsManager.getSettings(),
      choice.globalOverseerEnabled,
    );
    const chosen = await resolveHeadlessSelection(sdk, services, choice.input, prepared);
    if (choice.input.persistent === true) {
      assertPersistentModel(sdk, await loadHostAI(request.sdk), chosen.model);
    }
    return {
      model: reasoningSnapshot(chosen.model),
      thinking: chosen.thinking,
      diagnostics: chosen.diagnostics,
      ...(prepared.overseer === undefined ? {} : { overseer: prepared.overseer }),
    };
  }
  const modelRegistry = new sdk.ModelRegistry(services.modelRuntime);
  const model = choice.parent && modelRegistry.find(choice.parent.provider, choice.parent.id);
  const chosen = selectedModel(
    {
      ...choice,
      thinking: nativeModelThinking(choice.parent, choice.thinking, (provider, id) =>
        services.settingsManager.getModelThinkingLevel(provider, id),
      ),
    },
    { model, modelRegistry },
    sdk,
  );
  return { model: reasoningSnapshot(chosen.model), thinking: chosen.thinking };
}

function assertParkedContinuation(
  choice: Request["choice"],
  saved: WorkingState | undefined,
): void {
  if (choice.kind === "continue" && saved && choice.requestedModel === undefined) {
    assertLaunchModel(choice, saved.model);
  }
}

async function inspectTarget(input: unknown, candidate: boolean) {
  assertValid(requestSchema, input);
  const worker = selectWorkerSDK(input.sdk);
  const request = { ...input, sdk: worker.root };
  const sdk = await worker.load();
  const { choice } = request;
  const parked =
    choice.kind === "continue" && choice.parkedDir !== undefined
      ? (await import("./parking.ts")).parkedState(choice.parkedDir, choice, sdk.readWorkingSession)
      : undefined;
  const saved = parked?.saved;
  assertParkedContinuation(choice, saved);
  const { childServiceOptions, prepareChildServices } = await import("./child-runtime.ts");
  const prepared = candidate ? await prepareChildServices(sdk, request, saved) : undefined;
  const services =
    prepared?.services ??
    (await sdk.createAgentSessionServices(childServiceOptions(sdk, request, saved)));
  try {
    const selection = await resolveChoice(sdk, services, request, saved);
    return {
      selection,
      prepared,
      cwd: request.cwd,
      agentDir: request.agentDir,
      trusted: request.trusted,
      entry: request.entry,
      state: parked?.state,
      root: worker.root,
      load: () => Promise.resolve(sdk),
    };
  } finally {
    await services.modelRuntime.settleCredentialWrites();
  }
}

const authorizationSchema = obj({
  type: lit("authorize"),
  base: str(),
  rootId: str(),
  token: str(),
  firstId: str(),
  control: opt(str()),
});

const assignmentSchema = obj({ cwd: str(), agentDir: str(), owner: str(), root: str() });

export type ValidatedTarget = Awaited<ReturnType<typeof inspectTarget>>;

function redirectRunnerLog(log: string): void {
  // A detached runner can exit immediately after writing. Match file-backed stdio:
  // append synchronously, leaving encoding, callbacks and backpressure to Writable.
  const fd = fs.openSync(log, "a", 0o600);
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        fs.appendFileSync(fd, chunk);
        done();
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  globalThis.console = new Console(output);
  process.stdout.write = output.write.bind(output);
  process.stderr.write = output.write.bind(output);
  // Node also reports fatal unhandled rejections here. Registering an
  // unhandledRejection listener would prevent the default fatal exit.
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    fs.appendFileSync(fd, `${origin}: ${format(error)}\n`);
  });
}

/** No journal or actor ownership until the parent has published both and handed us its claim. */
export async function validateRunner(): Promise<
  Static<typeof authorizationSchema> & { validated: ValidatedTarget | undefined }
> {
  const cancel = () => process.exit(1);
  process.once("disconnect", cancel);
  if (!process.connected) {
    process.exit(1);
  }
  if (process.argv[2] === "--standby") {
    const sdk = process.env.PI_PACKAGE_DIR;
    if (sdk === undefined || sdk === "") {
      throw new Error("Missing standby SDK.");
    }
    await selectWorkerSDK(sdk).load();
    process.send?.("ready");
    const assignment: unknown = (await once(process, "message"))[0];
    assertValid(assignmentSchema, assignment);
    process.chdir(assignment.cwd);
    process.env.PI_CODING_AGENT_DIR = assignment.agentDir;
    process.env.PI_INTERCOM_ROOT_SESSION_ID = assignment.root;
    process.env.PI_INTERCOM_PARENT_SESSION_ID = assignment.owner;
  }
  const input: unknown = (await once(process, "message"))[0];
  if (isRecord(input) && input.type === "authorize") {
    assertValid(authorizationSchema, input);
    process.off("disconnect", cancel);
    redirectRunnerLog(path.join(runDirectory(input.base, input.rootId), "runner.log"));
    return { ...input, validated: undefined };
  }
  const validated = await inspectTarget(input, true).catch(async (error: unknown) => {
    await new Promise<void>((resolve) => {
      process.send?.({ error: errorText(error) }, () => resolve());
    });
    process.exit(1);
  });
  const message = new Promise<unknown>((resolve) => {
    process.once("message", (value: unknown) => {
      process.off("disconnect", cancel);
      resolve(value);
    });
  });
  process.send?.(validated.selection);
  const claim = await message;
  assertValid(authorizationSchema, claim);
  // The detached probe could not open the runner log before publication.
  redirectRunnerLog(path.join(runDirectory(claim.base, claim.rootId), "runner.log"));
  return { ...claim, validated };
}

if (import.meta.main) {
  process.once("disconnect", () => process.exit(1));
  const finish = (reply: Static<typeof replySchema>) => {
    // Loaded extension handles must not keep this one-shot process alive.
    process.send?.(reply, (error) => process.exit(error ? 1 : 0));
  };
  process.once("message", (value: unknown) => {
    void inspectTarget(value, false).then(
      ({ selection }) => finish(selection),
      (error: unknown) => finish({ error: errorText(error) }),
    );
  });
}
