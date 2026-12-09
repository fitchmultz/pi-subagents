import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type * as PiAI from "@earendil-works/pi-ai";
import type { Api, Model, Tool } from "@earendil-works/pi-ai";
import type {
  CreateAgentSessionRuntimeFactory,
  ContextWithSystemEvent,
  Extension,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "./contracts.ts";
import type { loadSDK, WorkingState } from "./host.ts";
import { shellCommand } from "./process.ts";
import { changeWorkingDirExtension, localCwdOwner } from "./cwd.ts";
import type { ToolEvent } from "./observation-state.ts";
import { backgroundCommands } from "./background-work.ts";
import type { OverseerSentinel } from "./overseer-sentinel.ts";
import { isRecord, recordAt, type UnknownRecord } from "../shared/unknown.ts";

const EDIT_TOOLS = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);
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
    typeof value.getCurrentTools === "function" &&
    typeof value.declarationsEqual === "function" &&
    (value.getMidConvoToolSupport === undefined ||
      typeof value.getMidConvoToolSupport === "function")
  );
}

async function loadHostTools(sdkRoot: string): Promise<HostTools> {
  const manifest = findPackageJSON(
    "@earendil-works/pi-ai",
    pathToFileURL(path.join(sdkRoot, "dist/index.js")),
  );
  if (manifest === undefined) {
    throw new Error(`Cannot locate @earendil-works/pi-ai for Pi host ${sdkRoot}`);
  }
  const entry = pathToFileURL(path.join(path.dirname(manifest), "dist/index.js")).href;
  const tools: unknown = await import(entry);
  if (!isHostTools(tools)) {
    throw new Error(`Missing native tool declaration helpers at ${entry}`);
  }
  return tools;
}

function supportsMidConvoToolChanges(
  model: Model<Api>,
  sharedSupport: MidConvoToolSupportFn | undefined,
): boolean {
  // The Ultra subscription uses stateless Interactions, not the API-key delta route.
  if (model.api === "google-interactions" && model.provider === "google-ai-ultra") {
    return false;
  }
  if (sharedSupport !== undefined) {
    return sharedSupport(model) === "changes";
  }
  // Fallback for @earendil-works/pi-ai hosts that do not export getMidConvoToolSupport.
  if (NON_MID_CONVO_TOOL_APIS.has(model.api)) {
    return false;
  }
  const compat = recordAt(model, "compat");
  if (!compat || compat.supportsMidConvoSystemMessages !== true) {
    return false;
  }
  if (RESPONSES_TOOL_APIS.has(model.api)) {
    return compat.supportsAdditionalTools === true;
  }
  return compat.supportsMidConvoToolChanges === true;
}

function shouldPreserveParentTools(
  launch: Pick<Launch, "context">,
  model: Model<Api>,
  sharedSupport: MidConvoToolSupportFn | undefined,
): boolean {
  return launch.context === "fork" && !supportsMidConvoToolChanges(model, sharedSupport);
}

type BranchReader = {
  readonly getHeader: ExtensionContext["sessionManager"]["getHeader"];
  readonly getEntries: (options?: { readonly images: "defer" }) => readonly SessionEntry[];
  readonly getBranch: (
    fromId?: string,
    options?: { readonly images: "defer" },
  ) => readonly SessionEntry[];
};

function legacyForkLeaf(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  sessionManager: BranchReader,
  owner: string,
): string | undefined {
  const parentFile = sessionManager.getHeader()?.parentSession;
  if (parentFile === undefined) {
    return undefined;
  }
  try {
    const [header, ...parent] = sdk.parseSessionEntries(fs.readFileSync(parentFile, "utf8"));
    if (header?.type !== "session" || header.id !== owner) {
      return undefined;
    }
    const byId = new Map(parent.map((entry) => [entry.id, entry]));
    // The launcher copies the original parent branch as the initial entries in file order.
    // Verify that prefix against the owner journal, even if its current leaf has since moved.
    let leaf: string | undefined;
    for (const entry of sessionManager.getEntries({ images: "defer" })) {
      const source = byId.get(entry.id);
      if (
        source === undefined ||
        source.type === "session" ||
        source.type !== entry.type ||
        source.timestamp !== entry.timestamp ||
        source.parentId !== entry.parentId ||
        entry.parentId !== (leaf ?? null)
      ) {
        break;
      }
      leaf = entry.id;
    }
    return leaf;
  } catch {
    return undefined;
  }
}

function parentToolDeclarations(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  sessionManager: BranchReader,
  { getCurrentTools }: HostTools,
  launch: Launch,
): readonly Tool[] {
  if (launch.context !== "fork") {
    return [];
  }
  const leaf =
    launch.forkParentEntryId === undefined
      ? legacyForkLeaf(sdk, sessionManager, launch.owner)
      : launch.forkParentEntryId;
  if (leaf === undefined || leaf === null) {
    return [];
  }
  const branch = sessionManager.getBranch(leaf, { images: "defer" });
  const messages = sdk.buildSessionContext([...branch], leaf).messages;
  return getCurrentTools(messages.filter((message) => message.role === "system"));
}

/** GenerateContent serializes the final tool list, including its order, as a request prefix. */
function orderedGenerateContentDeclarations(
  messages: ContextWithSystemEvent["messages"],
  parent: readonly Tool[],
  { getCurrentTools }: HostTools,
): ContextWithSystemEvent["messages"] | undefined {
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
    (message) => message.role === "system" && (message.toolsAdded || message.toolsRemoved),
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
  const footer = description.lastIndexOf(`\n\nCodemode: \`tools.${name}(args)\` resolves to `);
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
  refresh?: () => void,
): void {
  let changed = false;
  for (const extension of extensions) {
    if (reconcileGuardedTools(extension, preserved, tools)) {
      changed = true;
    }
  }
  if (changed) {
    refresh?.();
  }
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
  if (event.toolName !== "bash" || typeof event.input.command !== "string") {
    return;
  }
  const owner = pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo;
  if (owner && (owner.source === "builtin" || localCwdOwner(owner))) {
    const input = event.input;
    input.command = shellCommand(event.input.command, directory, token);
  }
}

interface GuardOptions {
  readonly activeLaunch: () => Launch;
  readonly directory: string;
  readonly token: string;
  readonly reconcileTools: (ctx: ExtensionContext) => Promise<void>;
}

const CHILD_ROLE_SECTION = [
  "You are a delegated subagent reporting results to your parent session, not speaking directly to the user.",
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
    return "This child is read-only (readOnly: true); file-editing tools are disabled.";
  }
  if (toolName === "notes" && input.op !== "list" && input.op !== "read" && input.op !== "search") {
    return 'This child is read-only (readOnly: true); only "list", "read", and "search" are allowed on notes.';
  }
  return undefined;
}

function guard(pi: ExtensionAPI, options: GuardOptions): void {
  const { activeLaunch, directory, token, reconcileTools } = options;
  pi.on("session_start", (_event, ctx) => reconcileTools(ctx));
  pi.on("before_agent_start", async (event, ctx) => {
    await reconcileTools(ctx);
    const { sections } = event.systemPromptOptions;
    sections.delegation_role =
      activeLaunch().readOnly === true
        ? `${CHILD_ROLE_SECTION}\n${READ_ONLY_SECTION}`
        : CHILD_ROLE_SECTION;
  });
  pi.on("turn_end", (event, ctx) => {
    if (activeLaunch().context === "fork" && event.toolResults.length > 0) {
      // Pi awaits this boundary before preparing the next turn's declarations.
      return reconcileTools(ctx);
    }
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
  return typeof Reflect.get(settings, "getToolExposure") === "function";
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
  readonly tool: (event: ToolEvent) => void;
  readonly sentinel?: OverseerSentinel | undefined;
}

export function childRuntime(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  launch: Launch,
  hooks: ChildHooks,
): CreateAgentSessionRuntimeFactory {
  return async ({ sessionManager }) => {
    const restore = hooks.saved ? { workingSession: hooks.saved } : {};
    if (!fs.existsSync(launch.sessionFile)) {
      throw new Error("Missing saved native session; refusing to create another.");
    }
    const settingsManager = sdk.SettingsManager.create(launch.cwd, launch.agentDir, {
      projectTrusted: launch.trusted,
    });
    const jobs = backgroundCommands(sdk);
    const cwdExtension = changeWorkingDirExtension(sdk);
    const guardedTools: {
      api?: ExtensionAPI;
      reconcile?: GuardOptions["reconcileTools"];
      project?: (
        messages: ContextWithSystemEvent["messages"],
      ) => ContextWithSystemEvent["messages"] | undefined;
    } = {};
    const services = await sdk.createAgentSessionServices({
      ...restore,
      cwd: launch.cwd,
      agentDir: launch.agentDir,
      settingsManager,
      resourceLoaderOptions: {
        additionalExtensionPaths: [launch.entry],
        extensionFactories: [
          {
            name: "codemode",
            builtin: true,
            factory: sdk.createCodemodeExtension({ mode: "on" }),
          },
          { name: "tool_search", builtin: true, factory: sdk.createToolSearchExtension() },
          { name: "mcp", builtin: true, factory: sdk.createMcpExtension() },
          ...(jobs ? [{ name: "background-command", builtin: true, factory: jobs }] : []),
          ...(cwdExtension
            ? [
                {
                  name: "change-working-dir",
                  replaceable: true,
                  builtin: true,
                  factory: cwdExtension,
                },
              ]
            : []),
          (pi) => {
            guardedTools.api = pi;
            guard(pi, {
              activeLaunch: hooks.activeLaunch ?? (() => launch),
              directory: hooks.directory,
              token: hooks.token,
              reconcileTools: async (ctx) => {
                await guardedTools.reconcile?.(ctx);
              },
            });
            pi.on("context_with_system", (event) => {
              const messages = guardedTools.project?.(event.messages);
              if (messages !== undefined) {
                return { messages };
              }
            });
            hooks.sentinel?.attach(pi);
            pi.on("session_start", (_event, ctx) => {
              hooks.started(pi, ctx);
            });
            pi.on("tool_execution_start", hooks.tool);
            pi.on("tool_execution_update", hooks.tool);
            pi.on("tool_execution_end", hooks.tool);
          },
        ],
      },
    });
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
    const tools = await loadHostTools(launch.sdk);
    const parent = parentToolDeclarations(sdk, sessionManager, tools, launch);
    const parentTools = new Map(
      parent.filter(({ name }) => CHILD_GUARDED_TOOLS.has(name)).map((tool) => [tool.name, tool]),
    );
    const empty = new Map<string, Tool>();
    let orderGenerateContentTools = false;
    guardedTools.project = (messages) =>
      orderGenerateContentTools && parent.length > 0
        ? orderedGenerateContentDeclarations(messages, parent, tools)
        : undefined;
    const reconcile = async (selected: Model<Api>, signal?: AbortSignal, refresh?: () => void) => {
      const effective =
        launch.context === "fork"
          ? ((await sdk.resolveRequestModel?.(selected, services.agentDir, signal)) ?? selected)
          : selected;
      orderGenerateContentTools =
        effective.provider === "google" && effective.api === "google-generative-ai";
      const preserved = shouldPreserveParentTools(launch, effective, tools.getMidConvoToolSupport)
        ? parentTools
        : empty;
      registerMissingAskQuestion(
        guardedTools.api,
        loadedExtensions.extensions,
        preserved.get("ask_question"),
      );
      reconcileForkTools(loadedExtensions.extensions, preserved, tools, refresh);
      if (refresh !== undefined && guardedTools.api !== undefined && preserved.size > 0) {
        activatePreservedTools(guardedTools.api, preserved);
      }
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
        thinkingLevel: launch.thinking,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };
}
