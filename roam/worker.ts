import { setTimeout as nextTurn } from "node:timers/promises";
import {
  arr,
  bool,
  checkValue,
  contribute,
  type Context,
  defineFacet,
  described,
  equal,
  forbidden,
  int,
  isChordError,
  lit,
  type NativeWatchable,
  obj,
  oneOf,
  opt,
  plugin,
  reportError,
  resolvedPath,
  type StoreSelf,
  str,
  TypedPath,
  union,
  until,
  untilAborted,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import {
  conversationKey,
  type ConversationKey,
  inputDraft,
  LocationInput,
  type Location,
  ModelChoice,
  switchOf,
} from "@earendil-works/pi-roam/v1/harness";
import * as worker from "@earendil-works/pi-roam/v1/worker";
import {
  againWhen,
  HarnessPlugins,
  type HeldThing,
  managedPart,
  type OpenHarness,
  SessionHarness,
  SessionSettings,
  switchesTools,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createSubagentsDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { roamNamespace, roamStringOptions } from "../src/durable/peer-contract.ts";
import { groupDefinition } from "../src/durable/state.ts";
import { recordAt } from "../src/shared/unknown.ts";
import type {
  ChildModelSync,
  ChildRegistration,
  DurableContext,
  Json,
  SchemaPrimitives,
  SubagentsHostAdapters as BridgeHostAdapterBundle,
} from "../src/durable/types.ts";
import { childModels } from "./child-models.ts";
import { isConversationKey, ReportEntry } from "./report-entry.ts";
import { SUBAGENTS_SWITCHES, SUBAGENTS_TOOLS_NAME, SubagentsToolsKind } from "./contract.ts";
import { subagentsPlugin } from "./plugin.ts";

// Roam's Chord builders take short bounds and variadic literals. Its `compile`
// compiles store expressions; `checkValue` is the schema validator.
function annotated<S extends Parameters<typeof described>[0]>(
  value: S,
  description: string | undefined,
): S {
  return description === undefined ? value : described(value, description);
}
const schema: SchemaPrimitives = {
  arr,
  bool: (options) => annotated(bool(), options?.description),
  checkValue,
  equal,
  lit: (value, options) => annotated(lit(value), options?.description),
  obj,
  opt,
  union,
  int: (bounds) => {
    const { description, minimum, maximum } = bounds ?? {};
    const range = {
      ...(minimum === undefined ? {} : { min: minimum }),
      ...(maximum === undefined ? {} : { max: maximum }),
    };
    return annotated(int(Object.keys(range).length === 0 ? undefined : range), description);
  },
  str: (options) => {
    const { description, ...rest } = options ?? {};
    return annotated(str(roamStringOptions(rest)), description);
  },
  oneOf: (values, options) => annotated(oneOf(...values), options?.description),
};

const SubagentsHostAdapters = plugin("fitchmultz.subagents.bridge").registry<
  BridgeHostAdapterBundle,
  BridgeHostAdapterBundle | undefined
>("host-adapters", { version: 1 });

// Official Roam exposes locations for reading. Fitch also exposes this worker write.
type PlacementHarness = OpenHarness & {
  moveLocation?: (
    options: { conversation: ConversationKey; location: LocationInput },
    context: Context,
  ) => Promise<Location | null>;
};
function isLocation(target: Json): target is LocationInput {
  return checkValue(LocationInput, target) === undefined;
}
async function expandHomePath(
  open: OpenHarness,
  parent: Location,
  cwd: string,
  context: Context,
): Promise<string | undefined> {
  const env = await open.env(parent, context);
  const home = await env?.absolutePath("~", context);
  const homeFolder = home?.ok === true ? resolvedPath(home.value, ".") : undefined;
  // A suffix with ".." can make expanded and literal paths agree. Check the bare "~".
  if (homeFolder !== undefined && homeFolder !== resolvedPath(parent.folder, "~")) {
    if (cwd === "~") {
      return homeFolder;
    }
    const homePath = cwd.startsWith("~\\") ? `~/${cwd.slice(2).replaceAll("\\", "/")}` : cwd;
    const expanded = await env?.absolutePath(homePath, context);
    if (expanded?.ok === true) {
      return resolvedPath(expanded.value, ".");
    }
    context.abortSignal?.throwIfAborted();
    throw new Error(
      `Could not resolve "${cwd}" on this working machine. Use an absolute path for cwd.`,
    );
  }
  context.abortSignal?.throwIfAborted();
  throw new Error(
    "This working machine did not resolve its home folder. Use an absolute path for cwd.",
  );
}
function assertContext(context: DurableContext): asserts context is Context {
  if (!("telemetry" in context && "value" in context)) {
    throw new Error("Missing Roam worker context");
  }
}
function assertId(id: number): asserts id is worker.ConversationId {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid conversation ID");
  }
}

function workEnded(error: unknown) {
  return (
    recordAt(recordAt(error, "details"), "message")?.["key"] === "workEnded" ||
    (error instanceof Error && error.message.includes("this session's work ended"))
  );
}

function agentNameTaken(error: unknown): boolean {
  if (recordAt(recordAt(error, "details"), "message")?.["key"] === "agentNameTaken") {
    return true;
  }
  return (
    error instanceof Error &&
    (/exists already/iu.test(error.message) || /can't be named/iu.test(error.message))
  );
}

function alreadyRegistered(error: unknown): boolean {
  return error instanceof Error && /is a subagent already/iu.test(error.message);
}

function missingConversation(error: unknown): boolean {
  if (recordAt(recordAt(error, "details"), "message")?.["key"] === "noConversation") {
    return true;
  }
  return error instanceof Error && /isn't one of this session's/iu.test(error.message);
}

function clampAgentName(name: string, suffix = ""): string {
  const normalized = name.trim().replace(/\s+/gu, " ");
  const base = normalized === "" ? "subagent" : normalized;
  const maxBase = Math.max(1, 200 - suffix.length);
  const clipped = base.length > maxBase ? base.slice(0, maxBase).toWellFormed().trimEnd() : base;
  return `${clipped === "" ? "subagent" : clipped}${suffix}`;
}

function candidateAgentNames(
  preferred: string,
  runId: number,
  conversationId: number,
): readonly string[] {
  const candidates: string[] = [];
  const add = (candidate: string, force = false) => {
    if ((force || candidate !== "main") && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };
  add(clampAgentName(preferred));
  add(clampAgentName(preferred, `-${runId}`));
  add(clampAgentName(preferred, `-${runId}-${conversationId}`), true);
  return candidates;
}

function isModelChoice(value: unknown): value is ModelChoice {
  return checkValue(ModelChoice, value) === undefined;
}

function modelChoiceOf({
  model,
  thinking,
  persistence,
  renewPersistentDeadline,
}: Pick<ChildRegistration, "model" | "thinking" | "persistence" | "renewPersistentDeadline">) {
  if (model === undefined) {
    return;
  }
  const choice = {
    provider: model.provider,
    model: model.modelId,
    thinking: thinking ?? "off",
    ...(persistence === undefined ? {} : { persistence }),
    ...(renewPersistentDeadline === undefined ? {} : { renewPersistentDeadline }),
  };
  return isModelChoice(choice) ? choice : undefined;
}

function isEntryId(value: number): value is worker.EntryId {
  return Number.isSafeInteger(value) && value > 0;
}

function baseRegistrationPayload(conversation: ConversationKey, child: ChildRegistration) {
  const { forkedAt } = child;
  if (forkedAt !== undefined && !isEntryId(forkedAt)) {
    throw new Error("Invalid fork entry ID");
  }
  return {
    conversation,
    ...(forkedAt === undefined ? {} : { forkedAt }),
    ...(child.tools === undefined ? {} : { tools: [...child.tools] }),
  };
}

function fullRegistrationPayload(conversation: ConversationKey, child: ChildRegistration) {
  const location =
    child.location !== undefined && isLocation(child.location) ? child.location : undefined;
  const model = modelChoiceOf(child);
  return {
    ...baseRegistrationPayload(conversation, child),
    ...(model === undefined ? {} : { model }),
    ...(location === undefined ? {} : { location }),
  };
}

function ignoreRegistrationError(error: unknown, context: Context): boolean {
  return alreadyRegistered(error) || workEnded(error) || context.abortSignal?.aborted === true;
}

type RegistrationInput =
  | (ReturnType<typeof baseRegistrationPayload> & { readonly name: string })
  | (ReturnType<typeof fullRegistrationPayload> & { readonly name: string });

async function addAgentWithFallback(
  addAgent: (input: RegistrationInput) => Promise<null>,
  base: ReturnType<typeof baseRegistrationPayload>,
  full: ReturnType<typeof fullRegistrationPayload>,
  name: string,
  useFallback: boolean,
  context: Context,
): Promise<"done" | "taken" | "fallback-taken" | "failed"> {
  try {
    await addAgent({ ...(useFallback ? base : full), name });
    return "done";
  } catch (error) {
    if (ignoreRegistrationError(error, context)) {
      return "done";
    }
    if (agentNameTaken(error)) {
      return useFallback ? "fallback-taken" : "taken";
    }
    if (useFallback || (full.model === undefined && full.location === undefined)) {
      reportError("Cannot register Pi Subagents child with Roam", error, context);
      return "failed";
    }
    try {
      await addAgent({ ...base, name });
      return "done";
    } catch (fallbackError) {
      if (ignoreRegistrationError(fallbackError, context)) {
        return "done";
      }
      if (agentNameTaken(fallbackError)) {
        return "fallback-taken";
      }
      reportError("Cannot register Pi Subagents child with Roam", fallbackError, context);
      return "failed";
    }
  }
}

async function registerChildWithRoam(
  open: OpenHarness | undefined,
  child: ChildRegistration,
  context: Context,
): Promise<void> {
  const agent = open?.closing === false ? open.objects?.agent : undefined;
  const spawn = agent === undefined ? undefined : withTicks(agent, "spawn");
  if (spawn === undefined) {
    return;
  }
  assertId(child.conversationId);
  const conversation = conversationKey(child.conversationId);
  const base = baseRegistrationPayload(conversation, child);
  const full = fullRegistrationPayload(conversation, child);
  const names = candidateAgentNames(child.label ?? child.name, child.runId, child.conversationId);
  const addAgent = (input: RegistrationInput) =>
    worker.chord((ctx) => spawn.addAgent(input, ctx), context);
  let useFallback = false;
  for (const name of names) {
    const status = await addAgentWithFallback(addAgent, base, full, name, useFallback, context);
    if (status === "done" || status === "failed") {
      return;
    }
    if (status === "fallback-taken") {
      useFallback = true;
    }
  }
}

function ignoreSyncError(error: unknown, context: Context): boolean {
  return missingConversation(error) || workEnded(error) || context.abortSignal?.aborted === true;
}

async function syncModelWithRoam(
  agent: NonNullable<NonNullable<OpenHarness["objects"]>["agent"]>,
  conversation: ConversationKey,
  change: ChildModelSync,
  context: Context,
): Promise<void> {
  const model = modelChoiceOf(change);
  const configureAgent = model === undefined ? undefined : withTicks(agent, "configure");
  if (configureAgent === undefined || model === undefined) {
    return;
  }
  try {
    await worker.chord((ctx) => configureAgent.setModel({ conversation, model }, ctx), context);
  } catch (error) {
    if (!ignoreSyncError(error, context)) {
      reportError("Cannot sync Pi Subagents child model with Roam", error, context);
    }
  }
}

async function syncToolsWithRoam(
  agent: NonNullable<NonNullable<OpenHarness["objects"]>["agent"]>,
  conversation: ConversationKey,
  tools: readonly string[] | undefined,
  context: Context,
): Promise<void> {
  const spawn = tools === undefined ? undefined : withTicks(agent, "spawn");
  if (spawn === undefined || tools === undefined) {
    return;
  }
  try {
    await worker.chord((ctx) => spawn.setTools({ conversation, tools: [...tools] }, ctx), context);
  } catch (error) {
    if (!ignoreSyncError(error, context)) {
      reportError("Cannot sync Pi Subagents child tools with Roam", error, context);
    }
  }
}

async function syncChildModelWithRoam(
  open: OpenHarness | undefined,
  change: ChildModelSync,
  context: Context,
): Promise<void> {
  const agent = open?.closing === false ? open.objects?.agent : undefined;
  if (agent === undefined) {
    return;
  }
  assertId(change.conversationId);
  const conversation = conversationKey(change.conversationId);
  await syncModelWithRoam(agent, conversation, change, context);
  await syncToolsWithRoam(agent, conversation, change.tools, context);
}

// Roam can start closing before Durable seals its scheduler. An earlier throw
// would fault the reporter permanently instead of preserving its move checkpoint.
async function waitForSeal(context: Context) {
  await untilAborted(context);
  context.abortSignal?.throwIfAborted();
}

type SwitchesRef = HeldThing<typeof SubagentsToolsKind>["ref"];
type Tools = NonNullable<worker.Extension["tools"]>;
type InstalledExtension = worker.Extension & { readonly tools: Tools };

async function waitForSwitches(ref: SwitchesRef, context: DurableContext) {
  assertContext(context);
  try {
    await until(ref.state, (state) => state.kind !== "loading", context);
  } catch {
    context.abortSignal?.throwIfAborted();
  }
}

function offerTools(
  self: Pick<StoreSelf, "contribute" | "writable">,
  extension: worker.Extension,
  harness: NativeWatchable<OpenHarness | undefined>,
  recoverModels: (open: OpenHarness, context: Context) => Promise<void>,
) {
  const { namespace, sections = [], tools: registered = [], ...lifecycle } = extension;
  const contribution = (tools: Tools): InstalledExtension => ({
    ...lifecycle,
    tools,
    ...(tools.length > 0 && namespace !== undefined ? { namespace } : {}),
    // Give each revision a list Roam retains even when it withholds a colliding tool.
    sections: [...sections],
  });
  // Saved children select this extension by name. Keep its tasks, hooks, and sections installed even without tools.
  const installed = self.writable<readonly [InstalledExtension]>([contribution([])]);
  self.contribute(HarnessPlugins, installed);
  let active: { readonly ref: SwitchesRef } | undefined;
  const tools = registered.map((tool) => {
    const name = switchOf(tool.name);
    return {
      name,
      tool: {
        ...tool,
        execute: async (...[args, api, context]: Parameters<typeof tool.execute>) => {
          const ref = active?.ref;
          if (ref?.state.value.kind === "loading") {
            await waitForSwitches(ref, context);
          }
          const liveUse = ref?.state.value.kind === "live" ? withTicks(ref, "use") : undefined;
          if (active?.ref !== ref || liveUse === undefined) {
            throw forbidden(`${tool.name} is no longer available here`);
          }
          if (liveUse.disabled.value.some((entry) => entry === name)) {
            throw forbidden(`${tool.name} is switched off here`);
          }
          return tool.execute(args, api, context);
        },
      },
    };
  });
  const publish = (next: Tools) => {
    const before = installed.value[0].tools;
    if (before.length !== next.length || before.some((tool, index) => tool !== next[index])) {
      installed.set([contribution(next)]);
    }
  };
  const ready = async (context: Context) => {
    const open = harness.value;
    const current = () => harness.value === open && harness.value?.closing === false;
    if (open === undefined || !current()) {
      return;
    }
    // Only work that can resume without another user action needs a model here:
    // Durable checks availability before hooks, and Roam resumes after readiness.
    await recoverModels(open, context);
    if (!current()) {
      return;
    }
    const root = await open.durable.root(context);
    // In Roam 1.12, Chord can deliver the change on the next turn, after the holding is already ready.
    while (current()) {
      const { extensions } = await root.agent(context);
      if (!current()) {
        return;
      }
      const given = extensions.find(({ name }) => name === extension.name);
      if (
        given === undefined ||
        given.sections === undefined ||
        given.sections === installed.value[0].sections
      ) {
        return;
      }
      await nextTurn(0, undefined, { signal: context.abortSignal });
    }
  };
  thingHarness(self, SubagentsToolsKind, (things) => {
    const nearest = things.at(-1);
    const use = nearest?.granted.has("use") === true ? withTicks(nearest.ref, "use") : undefined;
    if (use === undefined) {
      active = undefined;
      publish([]);
      return { ready };
    }
    const give = { ref: use };
    active = give;
    const disabled = use.disabled.value;
    publish(
      tools.filter(({ name }) => !disabled.some((entry) => entry === name)).map(({ tool }) => tool),
    );
    const follow = againWhen([use.disabled], (off) => off.join(","));
    return {
      ...managedPart(disabled),
      ready,
      again(refresh) {
        const stop = follow(refresh);
        return () => {
          stop();
          // Refreshes install the new give before releasing the old one. Withdrawal has no replacement.
          if (active === give) {
            active = undefined;
            try {
              publish([]);
            } catch (error) {
              // The plugin's contribution is already withdrawn when its owner ended first.
              if (!isChordError(error, "released")) {
                throw error;
              }
            }
          }
        };
      },
    };
  });
}

export default defineFacet((host) => {
  const group = worker.defineDoc(groupDefinition);
  contribute(host, subagentsPlugin.id("worker"), (part) => {
    const runtime = part.registry(worker.WorkerRuntime);
    const harness = part.registry(SessionHarness);
    const models = childModels(part, runtime, harness, group);
    const adapters = () => runtime.value.host.usableRegistry(SubagentsHostAdapters)?.value;
    const subagents = createSubagentsDurableExtensionWithPrimitives(worker, schema, {
      host: "roam",
      harness: () => {
        const open = harness.value;
        return open?.closing === false ? open.durable : undefined;
      },
      // Optional registries must not park our contribution when the bridge is absent.
      hostAdapters: adapters,
      registerChild(child, context) {
        assertContext(context);
        return registerChildWithRoam(harness.value, child, context);
      },
      syncChildModel(change, context) {
        assertContext(context);
        return syncChildModelWithRoam(harness.value, change, context);
      },
      resolveModel(requested, context, catalog) {
        assertContext(context);
        return models.resolve(requested, context, catalog);
      },
      prepareModels(inheritedFrom, context, catalog) {
        assertContext(context);
        if (inheritedFrom !== undefined) {
          assertId(inheritedFrom);
        }
        return models.prepare(inheritedFrom, context, catalog);
      },
      modelThinkingLevel(provider, modelId) {
        // The worker can read its shared session defaults, not a person's private picker preferences.
        const settings = runtime.value.host.usableRegistry(SessionSettings)?.value;
        const choice = settings?.known === true ? settings.model : undefined;
        return choice?.provider === provider && choice.model === modelId
          ? choice.thinking
          : undefined;
      },
      locationPolicy: "host-adapter",
      hostLocation: {
        async prepare({ parentConversationId, cwd }, context) {
          const open: PlacementHarness | undefined = harness.value;
          if (open === undefined || typeof open.moveLocation !== "function") {
            throw new Error("This host inherits its location. Omit cwd.");
          }
          assertId(parentConversationId);
          assertContext(context);
          const parent = await open.location(conversationKey(parentConversationId), context);
          if (parent === undefined) {
            throw new Error("The parent conversation has no location to resolve cwd against.");
          }
          const folder =
            cwd === "~" || cwd.startsWith("~/") || cwd.startsWith("~\\")
              ? await expandHomePath(open, parent, cwd, context)
              : resolvedPath(parent.folder, cwd);
          if (folder === undefined || checkValue(TypedPath, folder) !== undefined) {
            throw new Error("Invalid Roam working folder. Provide an absolute or relative path.");
          }
          return { machine: parent.machine, folder };
        },
        async apply({ conversationId, target }, context) {
          assertContext(context);
          const open: PlacementHarness | undefined =
            harness.value ?? (await until(harness, (value) => value !== undefined, context));
          if (open === undefined || open.closing || harness.value !== open) {
            await waitForSeal(context);
            return;
          }
          if (typeof open.moveLocation !== "function") {
            throw new Error("This host inherits its location. Omit cwd.");
          }
          if (!isLocation(target)) {
            throw new Error("Invalid saved Roam working location.");
          }
          assertId(conversationId);
          const childKey = conversationKey(conversationId);
          try {
            const placed = await open.moveLocation(
              { conversation: childKey, location: target },
              context,
            );
            if (placed === null) {
              throw new Error("Roam cleared the working location instead of placing the child.");
            }
            await until(
              open.locations,
              (rows) =>
                rows[childKey]?.machine === placed.machine &&
                rows[childKey].folder === placed.folder,
              context,
            );
            await open.ready(context);
            if (harness.value !== open || harness.value.closing) {
              await waitForSeal(context);
              return;
            }
            return placed.folder;
          } catch (error) {
            if (harness.value !== open || harness.value.closing || workEnded(error)) {
              await waitForSeal(context);
              return;
            }
            throw error;
          }
        },
      },
      inputDraft(notice) {
        const { label, text } = notice;
        const { conversation, outcome, body, usage, failure, model, cwd, changedFiles } = notice;
        if (!isConversationKey(conversation)) {
          throw new Error("Invalid child conversation");
        }
        return inputDraft({ kind: "subagent", conversation, name: label, outcome }, text, [], {
          kind: ReportEntry.kind,
          data: {
            label,
            ...(failure === undefined ? { body, outcome } : { body: "", outcome, failure }),
            ...(usage === undefined ? {} : { usage }),
            ...(model === undefined ? {} : { model }),
            ...(cwd === undefined ? {} : { cwd }),
            ...(changedFiles === undefined ? {} : { changedFiles }),
          },
        });
      },
    });
    switchesTools(part, SubagentsToolsKind, {
      description: roamNamespace.description,
      names: SUBAGENTS_SWITCHES,
      seed: SUBAGENTS_TOOLS_NAME,
      scope: "main",
    });
    offerTools(part, subagents, harness, models.recover);
  });
});
