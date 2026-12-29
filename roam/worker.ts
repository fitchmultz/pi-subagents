import {
  arr,
  bool,
  checkValue,
  contribute,
  type Context,
  defineFacet,
  described,
  type FacetSelf,
  forbidden,
  int,
  lit,
  obj,
  oneOf,
  opt,
  plugin,
  resolvedPath,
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
  switchesTools,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createSubagentsDurableExtensionWithPrimitives } from "../src/durable/core.ts";
import { roamStringOptions } from "../src/durable/peer-contract.ts";
import { recordAt } from "../src/shared/unknown.ts";
import type {
  DurableContext,
  DurableExtension,
  Json,
  SchemaPrimitives,
  SubagentsHostAdapters as BridgeHostAdapterBundle,
} from "../src/durable/types.ts";
import { CheckpointEntry, isConversationKey, ReportEntry } from "./checkpoint-entry.ts";
import {
  SUBAGENTS_SWITCHES,
  SUBAGENTS_TOOLS_NAME,
  type SubagentsToolsId,
  SubagentsToolsKind,
} from "./contract.ts";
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
    const { description, ...rest } = bounds ?? {};
    return annotated(
      int(rest.minimum === undefined ? undefined : { min: rest.minimum }),
      description,
    );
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

async function waitForSwitches(
  ref: HeldThing<typeof SubagentsToolsKind>["ref"],
  context: DurableContext,
) {
  assertContext(context);
  try {
    await until(ref.state, (state) => state.kind !== "loading", context);
  } catch {
    context.abortSignal?.throwIfAborted();
  }
}

function offerTools(
  self: FacetSelf,
  tools: DurableExtension["tools"],
  namespace: DurableExtension["namespace"],
) {
  let nearestNow: SubagentsToolsId | undefined;
  // Unlike the harness's code-mode-only switchedTools helper, keep these tools direct.
  thingHarness(self, SubagentsToolsKind, (things) => {
    const nearest = things.at(-1);
    nearestNow = nearest?.thing;
    const use = nearest === undefined ? undefined : withTicks(nearest.ref, "use");
    if (nearest === undefined || use === undefined) {
      return {};
    }
    const disabled = use.disabled.value;
    return {
      tools: tools.flatMap((tool) => {
        const name = switchOf(tool.name);
        if (disabled.some((entry) => entry === name)) {
          return [];
        }
        return [
          {
            ...tool,
            ...(namespace === undefined ? {} : { namespace }),
            execute: async (...[args, api, context]: Parameters<typeof tool.execute>) => {
              const { ref } = nearest;
              if (ref.state.value.kind === "loading") {
                await waitForSwitches(ref, context);
              }
              const liveUse = ref.state.value.kind === "live" ? withTicks(ref, "use") : undefined;
              if (nearestNow !== nearest.thing || liveUse === undefined) {
                throw forbidden(`${tool.name} is no longer available here`);
              }
              if (liveUse.disabled.value.some((entry) => entry === name)) {
                throw forbidden(`${tool.name} is switched off here`);
              }
              return tool.execute(args, api, context);
            },
          },
        ];
      }),
      ...managedPart(disabled),
      again: againWhen([use.disabled], (off) => off.join(",")),
    };
  });
}

export default defineFacet((host) => {
  contribute(host, subagentsPlugin.id("worker"), (part) => {
    const runtime = part.registry(worker.WorkerRuntime);
    const harness = part.registry(SessionHarness);
    const extension = createSubagentsDurableExtensionWithPrimitives(worker, schema, {
      host: "roam",
      // Optional registries must not park our contribution when the bridge is absent.
      hostAdapters: () => runtime.value.host.usableRegistry(SubagentsHostAdapters)?.value,
      locationPolicy: "host-adapter",
      hostLocation: {
        async prepare({ parentConversationId, cwd }, context) {
          const open: PlacementHarness | undefined = harness.value;
          if (open === undefined || typeof open.moveLocation !== "function") {
            throw new Error("This host inherits its location. Omit cwd.");
          }
          if (cwd === "~" || cwd.startsWith("~/") || cwd.startsWith("~\\")) {
            throw new Error(
              "Roam workers do not expand ~ paths. Provide an absolute or relative path.",
            );
          }
          assertId(parentConversationId);
          assertContext(context);
          const parent = await open.location(conversationKey(parentConversationId), context);
          if (parent === undefined) {
            throw new Error("The parent conversation has no location to resolve cwd against.");
          }
          const folder = resolvedPath(parent.folder, cwd);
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
            return waitForSeal(context);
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
          } catch (error) {
            if (harness.value !== open || harness.value.closing || workEnded(error)) {
              return waitForSeal(context);
            }
            throw error;
          }
          if (harness.value !== open || harness.value.closing) {
            return waitForSeal(context);
          }
        },
      },
      inputDraft(notice) {
        const { label, text } = notice;
        if (notice.kind === "checkpoint") {
          return inputDraft(
            { kind: "plugin", plugin: subagentsPlugin.name, name: "Overseer" },
            text,
            [],
            { kind: CheckpointEntry.kind, data: { label, reason: notice.reason } },
          );
        }
        const { conversation, outcome, body, usage, failure } = notice;
        if (!isConversationKey(conversation)) {
          throw new Error("Invalid child conversation");
        }
        return inputDraft({ kind: "subagent", conversation, name: label, outcome }, text, [], {
          kind: ReportEntry.kind,
          data: {
            ...(failure === undefined ? { body, outcome } : { body: "", outcome, failure }),
            ...(usage === undefined ? {} : { usage }),
          },
        });
      },
    });
    const { tools, namespace, ...lifecycle } = extension;
    // Task definitions, hooks, and report delivery outlive the tool switches.
    part.contribute(HarnessPlugins, [{ ...lifecycle, tools: [] }]);
    switchesTools(part, SubagentsToolsKind, {
      description: "Switch Fitch Pi Subagents tools on or off.",
      names: SUBAGENTS_SWITCHES,
      seed: SUBAGENTS_TOOLS_NAME,
    });
    offerTools(part, tools, namespace);
  });
});
