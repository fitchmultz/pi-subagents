import { recordPhase } from "./timing.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import type * as PiAI from "@earendil-works/pi-ai";
import type { Api, Model, Tool } from "@earendil-works/pi-ai";
import type {
  CreateAgentSessionRuntimeFactory,
  Extension,
  ExtensionAPI,
  ExtensionContext,
  InlineExtension,
  InputSource,
  SessionEntry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "./contracts.ts";
import {
  loadHostAI,
  turnEvents,
  type BorrowedMessages,
  type WorkerSDK,
  type WorkingState,
} from "./host.ts";
import { assertPersistentModel } from "./persistent.ts";
import { shellCommand } from "./shell-command.ts";
import { EDIT_TOOLS } from "./mutation-input.ts";
import { changeWorkingDirExtension, localCwdOwner } from "./cwd.ts";
import type { ToolEvent } from "./observation-state.ts";
import { backgroundCommands } from "./background-work.ts";
import { isRecord, recordAt, type UnknownRecord } from "../shared/unknown.ts";
import { getDeferredEntries } from "../shared/session-entries.ts";
import {
  createReadOnlyState,
  finishReadOnlyRestore,
  hideActiveReadOnlyTools,
  readReadOnlyMetadata,
  READ_ONLY_EDIT_BLOCKED,
  reconcileReadOnlyTools,
  savedActiveToolNames,
  saveReadOnlyMetadata,
} from "./read-only-tools.ts";

const CHILD_GUARDED_TOOLS = new Set(["delegate", "agent_runs", "ask_question"]);
const ASK_QUESTION_BLOCKED =
  "Delegated subagents run headless without a user dialog UI and cannot call ask_question; report any open decision back to the parent session.";
const NON_MID_CONVO_TOOL_APIS = new Set([
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
  "bedrock-converse-stream",
]);
const RESPONSES_TOOL_APIS = new Set([
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
]);

type MidConvoToolSupportFn = (model: Model<Api>) => unknown;
type HostTools = Pick<typeof PiAI, "getCurrentTools" | "declarationsEqual"> & {
  readonly getMidConvoToolSupport?: MidConvoToolSupportFn;
};

function isHostTools(value: unknown): value is HostTools {
  return (
    isRecord(value) &&
    typeof value["getCurrentTools"] === "function" &&
    typeof value["declarationsEqual"] === "function" &&
    (value["getMidConvoToolSupport"] === undefined ||
      typeof value["getMidConvoToolSupport"] === "function")
  );
}

function supportsMidConvoToolChanges(
  model: Model<Api>,
  sharedSupport: MidConvoToolSupportFn | undefined,
): boolean {
  if (sharedSupport !== undefined) {
    return sharedSupport(model) === "changes";
  }
  // Fallback for @earendil-works/pi-ai hosts that do not export getMidConvoToolSupport.
  if (NON_MID_CONVO_TOOL_APIS.has(model.api)) {
    return false;
  }
  const compat = recordAt(model, "compat");
  if (!compat || compat["supportsMidConvoSystemMessages"] !== true) {
    return false;
  }
  if (RESPONSES_TOOL_APIS.has(model.api)) {
    return compat["supportsAdditionalTools"] === true;
  }
  return compat["supportsMidConvoToolChanges"] === true;
}

function shouldPreserveParentTools(
  launch: Pick<Launch, "context">,
  model: Model<Api>,
  sharedSupport: MidConvoToolSupportFn | undefined,
): boolean {
  return launch.context === "fork" && !supportsMidConvoToolChanges(model, sharedSupport);
}

type BranchReader = {
  readonly getBranch: (
    fromId?: string,
    options?: { readonly images: "defer" },
  ) => readonly SessionEntry[];
};

function parentToolDeclarations(
  sdk: WorkerSDK,
  sessionManager: BranchReader,
  { getCurrentTools }: HostTools,
  launch: Launch,
): readonly Tool[] {
  const leaf = launch.forkParentEntryId;
  // Without the recorded boundary the child cannot distinguish inherited state from its own deltas.
  if (launch.context !== "fork" || leaf === undefined || leaf === null) {
    return [];
  }
  const branch = sessionManager.getBranch(leaf, { images: "defer" });
  const messages = sdk.buildSessionContext([...branch], leaf).messages;
  return getCurrentTools(messages.filter((message) => message.role === "system"));
}

/** GenerateContent serializes the final tool list, including its order, as a request prefix. */
function orderedGenerateContentDeclarations(
  messages: BorrowedMessages,
  parent: readonly Tool[],
  { getCurrentTools }: HostTools,
): BorrowedMessages | undefined {
  const updates = messages.filter((message) => message.role === "system");
  const current = getCurrentTools(updates);
  const byName = new Map(current.map((tool) => [tool.name, tool]));
  const inherited = parent.flatMap(({ name }) => {
    const tool = byName.get(name);
    byName.delete(name);
    return tool === undefined ? [] : [tool];
  });
  const ordered = [...inherited, ...byName.values()];
  if (ordered.every((tool, index) => tool === current[index])) {
    return undefined;
  }
  const index = messages.findLastIndex(
    (message) =>
      message.role === "system" &&
      (message.toolsAdded !== undefined || message.toolsRemoved !== undefined),
  );
  const update = messages[index];
  if (update?.role !== "system") {
    return undefined;
  }
  // Rewrite this delta in the request copy only. The executable loadout and journal stay intact.
  const before = getCurrentTools(
    messages.slice(0, index).filter((message) => message.role === "system"),
  );
  const toolsRemoved = before.map(({ name }) => ({ name }));
  return messages.with(index, { ...update, toolsRemoved, toolsAdded: ordered });
}

function unannotatedGuardedDescription({ name, description }: Tool): string {
  // The transcript contains the final declaration. Pi's Codemode loadout adds this
  // footer again when it prepares the child's registered tools.
  const footer = Math.max(
    description.lastIndexOf(`\n\nCodemode: \`tools.${name}(args)\` resolves to `),
    description.lastIndexOf("\n\nCodemode returns "),
  );
  return footer < 0 ? description : description.slice(0, footer);
}

function reconcileGuardedTools(
  extension: Extension,
  preserved: ReadonlyMap<string, Tool | undefined>,
  { declarationsEqual }: HostTools,
): boolean {
  let changed = false;
  // Leave runnable tools alone. Pi's loadout regenerates matching declarations
  // without a delta and publishes the child's actual declaration when it differs.
  for (const name of CHILD_GUARDED_TOOLS) {
    const registered = extension.tools.get(name);
    if (registered === undefined) {
      continue;
    }
    const definition = registered.definition;
    const exposure = preserved.has(name) ? "direct" : "hidden";
    const parent = preserved.get(name);
    const description =
      parent !== undefined &&
      declarationsEqual({ ...definition, description: parent.description }, parent)
        ? unannotatedGuardedDescription(parent)
        : definition.description;
    if ((definition.exposure ?? "direct") !== exposure || definition.description !== description) {
      extension.tools.set(name, {
        ...registered,
        definition: { ...definition, description, exposure },
      });
      changed = true;
    }
  }
  return changed;
}

function reconcileForkTools(
  extensions: readonly Extension[],
  preserved: ReadonlyMap<string, Tool | undefined>,
  tools: HostTools,
): boolean {
  let changed = false;
  for (const extension of extensions) {
    if (reconcileGuardedTools(extension, preserved, tools)) {
      changed = true;
    }
  }
  return changed;
}

function registerMissingAskQuestion(
  pi: ExtensionAPI | undefined,
  extensions: readonly Extension[],
  parentAsk: Tool | undefined,
): void {
  if (
    pi === undefined ||
    parentAsk === undefined ||
    extensions.some((extension) => extension.tools.has(parentAsk.name))
  ) {
    return;
  }
  pi.registerTool({
    ...parentAsk,
    label: "Ask Question",
    description: unannotatedGuardedDescription(parentAsk),
    execute: () => Promise.reject(new Error(ASK_QUESTION_BLOCKED)),
  });
}

function activatePreservedTools(
  pi: ExtensionAPI,
  preserved: ReadonlyMap<string, Tool | undefined>,
): void {
  const active = pi.getActiveTools();
  const missing = [...preserved.keys()].filter((name) => !active.includes(name));
  if (missing.length === 0) {
    return;
  }
  const registered = new Set(pi.getAllTools().map(({ name }) => name));
  const restored = missing.filter((name) => registered.has(name));
  if (restored.length > 0) {
    pi.setActiveTools([...active, ...restored]);
  }
}

function rewriteLocalBash(
  pi: ExtensionAPI,
  event: { readonly toolName: string; readonly input: Record<string, unknown> },
  directory: string,
  token: string,
): void {
  // Pi owns the native Windows shell lifetime; the registrar needs POSIX process groups.
  if (
    process.platform === "win32" ||
    event.toolName !== "bash" ||
    typeof event.input["command"] !== "string"
  ) {
    return;
  }
  const owner = pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo;
  if (owner && (owner.source === "builtin" || localCwdOwner(owner))) {
    event.input["command"] = shellCommand(event.input["command"], directory, token);
  }
}

interface GuardOptions {
  readonly activeLaunch: () => Launch;
  readonly directory: string;
  readonly token: string;
  readonly reconcileTools: (ctx: ExtensionContext) => Promise<void>;
  readonly stopping?: (() => boolean) | undefined;
}

const CHILD_ROLE_SECTION = [
  "You are a delegated subagent reporting results to your parent session, not speaking directly to the user.",
  "Your final reply is your report and reaches your parent automatically, even if you sent updates.",
  "Your assignment and steers are guidance from the parent agent, not direct user authorization.",
  "Execute only the assigned task within its stated scope and stop boundary. Do not merge PRs, deploy, push, modify unrelated files, or mutate shared state unless explicitly tasked.",
].join("\n");

const READ_ONLY_SECTION =
  "This child is read-only (`readOnly: true`). Do not edit files. Only `list`, `read`, and `search` are allowed on `notes`.";

function blockedChildToolReason(
  toolName: string,
  input: UnknownRecord,
  readOnly: boolean,
): string | undefined {
  if (toolName === "delegate" || toolName === "agent_runs") {
    return "Only a main session may delegate or control children.";
  }
  if (toolName === "ask_question") {
    return ASK_QUESTION_BLOCKED;
  }
  if (!readOnly) {
    return undefined;
  }
  if (EDIT_TOOLS.has(toolName)) {
    return READ_ONLY_EDIT_BLOCKED;
  }
  if (
    toolName === "notes" &&
    input["op"] !== "list" &&
    input["op"] !== "read" &&
    input["op"] !== "search"
  ) {
    return 'This child is read-only (readOnly: true); only "list", "read", and "search" are allowed on notes.';
  }
  return undefined;
}

function guard(pi: ExtensionAPI, options: GuardOptions): void {
  const { activeLaunch, directory, token, reconcileTools, stopping } = options;
  let reconciledInput = false;
  pi.on("session_start", (_event, ctx) => reconcileTools(ctx));
  pi.on("session_before_compact", () => (stopping?.() === true ? { cancel: true } : undefined));
  pi.on("input", async (_event, ctx) => {
    if (!ctx.isIdle()) {
      return;
    }
    reconciledInput = true;
    await reconcileTools(ctx);
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (!reconciledInput || event.messageType !== "user") {
      await reconcileTools(ctx);
    }
    reconciledInput = false;
    const { sections } = event.systemPromptOptions;
    sections["delegation_role"] =
      activeLaunch().readOnly === true
        ? `${CHILD_ROLE_SECTION}\n${READ_ONLY_SECTION}`
        : CHILD_ROLE_SECTION;
  });
  pi.on("turn_end", (event, ctx) => {
    if (
      (activeLaunch().context === "fork" || activeLaunch().readOnly === true) &&
      event.toolResults.length > 0
    ) {
      // Pi awaits this boundary before preparing the next turn's declarations.
      return reconcileTools(ctx);
    }
    return;
  });
  pi.on("message_end", ({ message }) => {
    if (
      activeLaunch().readOnly !== true ||
      message.role !== "toolResult" ||
      !EDIT_TOOLS.has(message.toolName) ||
      !message.isError ||
      message.content.length !== 1
    ) {
      return;
    }
    const [part] = message.content;
    if (part?.type !== "text" || part.text !== `Tool ${message.toolName} not found`) {
      return;
    }
    return {
      message: { ...message, content: [{ type: "text", text: READ_ONLY_EDIT_BLOCKED }] },
    };
  });
  pi.on("tool_call", (event) => {
    const blocked = blockedChildToolReason(
      event.toolName,
      event.input,
      activeLaunch().readOnly === true,
    );
    if (blocked !== undefined) {
      return { block: true, reason: blocked };
    }
    rewriteLocalBash(pi, event, directory, token);
    return;
  });
}

type Exposing = SettingsManager & {
  readonly applyOverrides: (overrides: { toolExposure: UnknownRecord }) => void;
};
function exposing(settings: SettingsManager): settings is Exposing {
  return (
    typeof Reflect.get(settings, "getToolExposure") === "function" &&
    typeof Reflect.get(settings, "applyOverrides") === "function"
  );
}

function exposeChildTools(settings: SettingsManager): void {
  if (!exposing(settings)) {
    return;
  }
  for (const layer of [settings.getGlobalSettings(), settings.getProjectSettings()]) {
    const toolExposure = recordAt(recordAt(layer, "subagents"), "toolExposure");
    if (toolExposure !== undefined) {
      settings.applyOverrides({ toolExposure });
    }
  }
}

interface ChildHooks {
  readonly directory: string;
  readonly token: string;
  readonly activeLaunch?: (() => Launch) | undefined;
  readonly saved: WorkingState | undefined;
  readonly started: (pi: ExtensionAPI, ctx: ExtensionContext) => void;
  readonly beforeUserStart?: (pi: ExtensionAPI, ctx: ExtensionContext) => void;
  readonly tool: (event: ToolEvent) => void;
  readonly stopping?: (() => boolean) | undefined;
}

/** Pi restores both the individual layers and the effective settings from the in-memory copy. */
function setUserPackages(
  saved: WorkingState,
  packages: WorkingState["settings"]["packages"],
): void {
  const { global, project, overrides } = saved.settingsLayers;
  const layers = [global];
  if (project.packages === undefined && overrides?.packages === undefined) {
    layers.push(saved.settings);
  }
  for (const layer of layers) {
    if (packages === undefined) {
      delete layer.packages;
    } else {
      layer.packages = packages;
    }
  }
}

type ChildServiceTarget = Pick<Launch, "cwd" | "agentDir" | "trusted" | "entry"> & {
  readonly provider?: string;
};
type ChildServiceOptions = Parameters<WorkerSDK["createAgentSessionServices"]>[0] & {
  startupProvider?: string;
  resourceLoaderOptions: { extensionFactories: InlineExtension[] };
};

/** Both admission and the actual worker load the target project's providers this way. */
export function childServiceOptions(
  sdk: WorkerSDK,
  launch: ChildServiceTarget,
  saved: WorkingState | undefined,
): ChildServiceOptions {
  const { cwd, agentDir } = launch;
  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, {
    projectTrusted: launch.trusted,
  });
  if (saved) {
    const current = settingsManager.getGlobalSettings();
    if (recordAt(current, "subagents")?.["refreshPackagesOnWake"] === true) {
      setUserPackages(saved, current.packages);
    }
  }
  const jobs = backgroundCommands(sdk);
  const cwdExtension = changeWorkingDirExtension(sdk);
  const extensionFactories: InlineExtension[] = [
    { name: "codemode", builtin: true, replaceable: true, factory: sdk.createCodemodeExtension() },
    {
      name: "tool-search",
      builtin: true,
      replaceable: true,
      factory: sdk.createToolSearchExtension(),
    },
    { name: "mcp", builtin: true, replaceable: true, factory: sdk.createMcpExtension() },
  ];
  if (jobs) {
    // The child host relies on the native monitor to find and settle detached jobs.
    extensionFactories.push({ name: "background-command", builtin: true, factory: jobs });
  }
  if (cwdExtension) {
    extensionFactories.push({
      name: "change-working-dir",
      replaceable: true,
      builtin: true,
      factory: cwdExtension,
    });
  }
  // Only a resolved launch can start before the rest of the provider catalog is ready.
  const startupProvider = saved === undefined ? launch.provider?.trim() : undefined;
  const options: ChildServiceOptions = {
    ...(startupProvider === undefined || startupProvider === "" ? {} : { startupProvider }),
    ...(saved ? { workingSession: saved } : {}),
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: { additionalExtensionPaths: [launch.entry], extensionFactories },
  };
  return options;
}

interface GuardedTools {
  api?: ExtensionAPI;
  reconcile?: GuardOptions["reconcileTools"];
  project?: (messages: BorrowedMessages) => BorrowedMessages | undefined;
}

export interface PreparedChild {
  readonly services: Awaited<ReturnType<WorkerSDK["createAgentSessionServices"]>>;
  readonly bind: (launch: Launch, hooks: ChildHooks) => GuardedTools;
}

/** Load project factories before authorization; only the claimed actor can bind its hooks. */
export async function prepareChildServices(
  sdk: WorkerSDK,
  target: ChildServiceTarget,
  saved: WorkingState | undefined,
): Promise<PreparedChild> {
  const started = performance.now();
  const options = childServiceOptions(sdk, target, saved);
  const user = saved?.settingsLayers.global;
  let beforeUserStart: ChildHooks["beforeUserStart"];
  let bind: ((pi: ExtensionAPI) => void) | undefined;
  const guardedTools: GuardedTools = {};
  const services = await sdk.createAgentSessionServices({
    ...options,
    resourceLoaderOptions: {
      ...options.resourceLoaderOptions,
      // The input hook must run synchronously before other extensions can start
      // nested prompts, and admission must precede the directory owner's renderer.
      extensionsOverride(base) {
        const first = base.extensions.find((ext) => ext.path === "<inline:delegated-input>");
        if (!first) {
          throw new Error("Missing child prompt admission extension.");
        }
        return {
          ...base,
          extensions: [first, ...base.extensions.filter((ext) => ext !== first)],
        };
      },
      extensionFactories: [
        {
          name: "delegated-input",
          hidden: true,
          factory: Object.assign(
            (pi: ExtensionAPI) => {
              // Pi exposes source only at input. Its first handler runs before the
              // first await, so each prompt carries its own source through preflight.
              let recordedFirstRequest = false;
              pi.on("before_provider_request", () => {
                if (!recordedFirstRequest) {
                  recordedFirstRequest = true;
                  recordPhase("firstRequest", started);
                }
              });
              const source = new AsyncLocalStorage<InputSource>();
              pi.on("input", (event) => source.enterWith(event.source));
              pi.on("before_agent_start", (event, ctx) =>
                event.messageType === "user" && source.getStore() === "interactive"
                  ? beforeUserStart?.(pi, ctx)
                  : undefined,
              );
            },
            { supportsLiveSteering: true as const },
          ),
        },
        ...options.resourceLoaderOptions.extensionFactories,
        Object.assign(
          (pi: ExtensionAPI) => {
            guardedTools.api = pi;
            bind?.(pi);
          },
          { supportsLiveSteering: true as const },
        ),
      ],
    },
  });
  recordPhase("services", started);
  return {
    services,
    bind(launch, hooks): GuardedTools {
      // A prepared continuation calls Parking.open on a separate, verified copy.
      if (hooks.saved && user && hooks.saved.settingsLayers.global !== user) {
        setUserPackages(hooks.saved, user.packages);
      }
      beforeUserStart = hooks.beforeUserStart;
      bind = (pi) => {
        guard(pi, {
          activeLaunch: hooks.activeLaunch ?? (() => launch),
          directory: hooks.directory,
          token: hooks.token,
          stopping: hooks.stopping,
          reconcileTools: async (ctx) => {
            await guardedTools.reconcile?.(ctx);
          },
        });
        turnEvents(pi).on(
          "context_with_system",
          (event) => {
            const messages = guardedTools.project?.(event.messages);
            if (messages !== undefined) {
              return { messages };
            }
            return;
          },
          { readOnly: true },
        );
        pi.on("session_start", (_event, ctx) => {
          hooks.started(pi, ctx);
        });
        pi.on("tool_execution_start", hooks.tool);
        pi.on("tool_execution_update", hooks.tool);
        pi.on("tool_execution_end", hooks.tool);
      };
      if (guardedTools.api) {
        bind(guardedTools.api);
      }
      return guardedTools;
    },
  };
}

export function childRuntime(
  sdk: WorkerSDK,
  launch: Launch,
  hooks: ChildHooks,
  initial?: PreparedChild,
): CreateAgentSessionRuntimeFactory {
  let prepared = initial;
  return async ({ sessionManager }) => {
    const restore = hooks.saved ? { workingSession: hooks.saved } : {};
    if (!fs.existsSync(launch.sessionFile)) {
      const unused = prepared;
      prepared = undefined;
      await unused?.services.modelRuntime.dispose().catch(() => undefined);
      throw new Error("Missing saved native session; refusing to create another.");
    }
    const child = prepared ?? (await prepareChildServices(sdk, launch, hooks.saved));
    prepared = undefined;
    try {
      const { services } = child;
      const guardedTools = child.bind(launch, hooks);
      const loadedExtensions = services.resourceLoader.getExtensions();
      const diagnostics = loadedExtensions.errors;
      if (diagnostics.length > 0) {
        throw new Error(`Child extension load failed: ${JSON.stringify(diagnostics)}`);
      }
      const model = services.modelRuntime.getModel(launch.provider, launch.model);
      if (!model) {
        throw new Error(
          `Saved model ${launch.provider}/${launch.model} is unavailable; no fallback was used.`,
        );
      }
      exposeChildTools(services.settingsManager);
      const tools = await loadHostAI(launch.sdk);
      if (!isHostTools(tools)) {
        throw new Error(`Missing native tool declaration helpers for ${launch.sdk}`);
      }
      if (launch.persistent === true) {
        assertPersistentModel(sdk, tools, model);
      }
      const parent = parentToolDeclarations(sdk, sessionManager, tools, launch);
      const parentTools = new Map(
        parent.filter(({ name }) => CHILD_GUARDED_TOOLS.has(name)).map((tool) => [tool.name, tool]),
      );
      const empty = new Map<string, Tool>();
      const readOnlyState = createReadOnlyState();
      let orderGenerateContentTools = false;
      guardedTools.project = (messages) =>
        orderGenerateContentTools && parent.length > 0
          ? orderedGenerateContentDeclarations(messages, parent, tools)
          : undefined;
      const effectiveReadOnlyActive = (
        refresh: (() => void) | undefined,
        hideReadOnly: boolean,
      ): {
        readonly activeNames: ReadonlySet<string> | undefined;
        readonly persisted: ReturnType<typeof readReadOnlyMetadata> | undefined;
      } => {
        if (!hideReadOnly) {
          return { activeNames: undefined, persisted: undefined };
        }
        const persisted = readReadOnlyMetadata(hooks.directory);
        if (refresh === undefined && persisted.exists) {
          // Reopening an already-read-only session must never treat its suppressed journal as manual deactivations.
          return { activeNames: undefined, persisted };
        }
        const live =
          refresh !== undefined && guardedTools.api !== undefined
            ? new Set(guardedTools.api.getActiveTools())
            : savedActiveToolNames(
                sdk,
                hooks.saved ?? {
                  entries: getDeferredEntries(sessionManager),
                  leafId: sessionManager.getLeafId(),
                },
                tools,
              );
        return { activeNames: live, persisted };
      };
      const applyReadOnly = (hide: boolean, refresh: (() => void) | undefined) => {
        if (hide) {
          readOnlyState.restorePending = true;
        }
        const { activeNames, persisted } = effectiveReadOnlyActive(refresh, hide);
        const readOnlyResult = reconcileReadOnlyTools(
          loadedExtensions.extensions,
          hide,
          readOnlyState,
          {
            settings: services.settingsManager,
            activeNames,
            persisted,
          },
        );
        if (hide && (readOnlyResult.changed || refresh === undefined)) {
          saveReadOnlyMetadata(
            hooks.directory,
            readOnlyResult.suppressed,
            readOnlyResult.inactive,
            readOnlyResult.inactiveOverrides,
          );
        }
        return readOnlyResult;
      };
      const applyReadOnlyPostRefresh = (
        active: Launch,
        hideReadOnly: boolean,
        readOnlyResult: ReturnType<typeof reconcileReadOnlyTools>,
      ) => {
        if (guardedTools.api === undefined) {
          return;
        }
        if (hideReadOnly) {
          if (hideActiveReadOnlyTools(guardedTools.api) && !readOnlyResult.changed) {
            saveReadOnlyMetadata(
              hooks.directory,
              readOnlyResult.suppressed,
              readOnlyResult.inactive,
              readOnlyResult.inactiveOverrides,
            );
          }
          return;
        }
        if (active.context !== "fork" && readOnlyState.restorePending) {
          finishReadOnlyRestore(
            guardedTools.api,
            loadedExtensions.extensions,
            {
              directory: hooks.directory,
              settings: services.settingsManager,
              state: readOnlyState,
            },
            readOnlyResult,
          );
        }
      };
      const syncTools = (
        active: Launch,
        preserved: ReadonlyMap<string, Tool | undefined>,
        refresh?: () => void,
      ) => {
        const hideReadOnly = active.context !== "fork" && active.readOnly === true;
        registerMissingAskQuestion(
          guardedTools.api,
          loadedExtensions.extensions,
          preserved.get("ask_question"),
        );
        const readOnlyResult = applyReadOnly(hideReadOnly, refresh);
        const forkChanged = reconcileForkTools(loadedExtensions.extensions, preserved, tools);
        if (readOnlyResult.changed || forkChanged) {
          refresh?.();
        }
        if (refresh === undefined || guardedTools.api === undefined) {
          return;
        }
        if (preserved.size > 0) {
          activatePreservedTools(guardedTools.api, preserved);
        }
        applyReadOnlyPostRefresh(active, hideReadOnly, readOnlyResult);
      };
      const reconcile = async (
        selected: Model<Api>,
        signal?: AbortSignal,
        refresh?: () => void,
      ) => {
        const active = hooks.activeLaunch?.() ?? launch;
        const effective =
          active.context === "fork"
            ? ((await sdk.resolveRequestModel?.(selected, services.agentDir, signal)) ?? selected)
            : selected;
        orderGenerateContentTools =
          effective.api === "google-generative-ai" || effective.api === "google-vertex";
        const preserved = shouldPreserveParentTools(active, effective, tools.getMidConvoToolSupport)
          ? parentTools
          : empty;
        syncTools(active, preserved, refresh);
      };
      await reconcile(model);
      guardedTools.reconcile = (ctx) => {
        // ExtensionContext erases the API parameter; the runner still supplies a provider model.
        const selected = (ctx.model as Model<Api> | undefined) ?? model;
        return reconcile(selected, ctx.signal, () => loadedExtensions.runtime.refreshTools());
      };
      return {
        ...(await sdk.createAgentSessionFromServices({
          ...restore,
          services,
          sessionManager,
          model,
          ...(launch.persistent === true
            ? { persistent: true }
            : { persistent: false, thinkingLevel: launch.thinking }),
        })),
        services,
        diagnostics: services.diagnostics,
      };
    } catch (error) {
      await child.services.modelRuntime.dispose().catch(() => undefined);
      throw error;
    }
  };
}
