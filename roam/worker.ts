import { setTimeout as nextTurn } from "node:timers/promises";
import {
  arr,
  bool,
  checkValue,
  contribute,
  type Context,
  defineFacet,
  described,
  forbidden,
  int,
  isChordError,
  lit,
  type NativeWatchable,
  obj,
  oneOf,
  opt,
  plugin,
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
import { createSubagentsDurableRuntime } from "../src/durable/core.ts";
import { roamNamespace, roamStringOptions } from "../src/durable/peer-contract.ts";
import { groupDefinition } from "../src/durable/state.ts";
import type { CheckpointRequest, CheckpointRuntime } from "../src/durable/tools.ts";
import { recordAt } from "../src/shared/unknown.ts";
import type {
  DurableContext,
  DurableExtension,
  Json,
  SchemaPrimitives,
  SubagentsHostAdapters as BridgeHostAdapterBundle,
} from "../src/durable/types.ts";
import { childModels } from "./child-models.ts";
import { serveCheckpointActions } from "./checkpoint-actions.ts";
import { CheckpointEntry, isConversationKey, ReportEntry } from "./checkpoint-entry.ts";
import { SUBAGENTS_SWITCHES, SUBAGENTS_TOOLS_NAME, SubagentsToolsKind } from "./contract.ts";
import { subagentsPlugin } from "./plugin.ts";

// Roam's Chord builders take short bounds and variadic literals. Its `compile`
// compiles store expressions; `checkValue` is the schema validator.
function annotated<S>(value: S, description: string | undefined): S {
  return description === undefined ? value : described(value, description);
}
const schema: SchemaPrimitives = {
  arr,
  bool: (options) => annotated(bool(), options?.description),
  checkValue,
  lit: (value, options) => annotated(lit(value), options?.description),
  obj,
  opt,
  union,
  int: (bounds) => {
    const { description, minimum } = bounds ?? {};
    return annotated(int(minimum === undefined ? undefined : { min: minimum }), description);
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
  const homePath = cwd.startsWith("~\\") ? `~/${cwd.slice(2).replaceAll("\\", "/")}` : cwd;
  const expanded = cwd === "~" ? home : await env?.absolutePath(homePath, context);
  // A suffix with ".." can make expanded and literal paths agree. Check the bare "~".
  if (
    homeFolder === undefined ||
    homeFolder === resolvedPath(parent.folder, "~") ||
    expanded?.ok !== true
  ) {
    context.abortSignal?.throwIfAborted();
    throw new Error(
      "This working machine did not resolve its home folder. Use an absolute path for cwd.",
    );
  }
  return resolvedPath(expanded.value, ".");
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
    recordAt(recordAt(error, "details"), "message")?.key === "workEnded" ||
    (error instanceof Error && error.message.includes("this session's work ended"))
  );
}

// Roam can start closing before Durable seals its scheduler. An earlier throw
// would fault the reporter permanently instead of preserving its move checkpoint.
async function waitForSeal(context: Context) {
  await untilAborted(context);
  context.abortSignal?.throwIfAborted();
}

type SwitchesRef = HeldThing<typeof SubagentsToolsKind>["ref"];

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
  extension: DurableExtension,
  harness: NativeWatchable<OpenHarness | undefined>,
  recoverModels: (open: OpenHarness, context: Context) => Promise<void>,
) {
  const { namespace, sections, ...lifecycle } = extension;
  const contribution = (tools: DurableExtension["tools"]): DurableExtension => ({
    ...lifecycle,
    tools,
    ...(tools.length > 0 && namespace !== undefined ? { namespace } : {}),
    // Give each revision a list Roam retains even when it withholds a colliding tool.
    sections: [...sections],
  });
  // Saved children select this extension by name. Keep its tasks, hooks, and sections installed even without tools.
  const installed = self.writable<readonly [DurableExtension]>([contribution([])]);
  self.contribute(HarnessPlugins, installed);
  let active: { readonly ref: SwitchesRef } | undefined;
  const tools = extension.tools.map((tool) => {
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
  const publish = (next: DurableExtension["tools"]) => {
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
    const root = await open.durable.root(context);
    // In Roam 1.12, Chord can deliver the change on the next turn, after the holding is already ready.
    while (current()) {
      const { extensions } = await root.agent(context);
      const given = extensions.find(({ name }) => name === extension.name);
      if (
        given === undefined ||
        ("sections" in given && given.sections === installed.value[0].sections)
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
  let checkpoint:
    | ((request: CheckpointRequest, api: CheckpointRuntime, context: Context) => Promise<void>)
    | undefined;
  serveCheckpointActions(host, group, async (request, api, context) => {
    if (checkpoint === undefined) {
      throw forbidden("Pi Subagents is not ready in this session.");
    }
    await checkpoint(request, api, context);
  });
  contribute(host, subagentsPlugin.id("worker"), (part) => {
    const runtime = part.registry(worker.WorkerRuntime);
    const harness = part.registry(SessionHarness);
    const models = childModels(part, runtime, harness, group);
    const adapters = () => runtime.value.host.usableRegistry(SubagentsHostAdapters)?.value;
    const subagents = createSubagentsDurableRuntime(worker, schema, {
      host: "roam",
      // Optional registries must not park our contribution when the bridge is absent.
      hostAdapters: adapters,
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
        if (notice.kind === "checkpoint") {
          const { kind: _kind, text: _text, ...data } = notice;
          return inputDraft(
            { kind: "plugin", plugin: subagentsPlugin.name, name: "Overseer" },
            text,
            [],
            { kind: CheckpointEntry.kind, data },
          );
        }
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
    checkpoint = subagents.checkpoint;
    offerTools(part, subagents.extension, harness, models.recover);
  });
});
