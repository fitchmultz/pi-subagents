import { setTimeout as delay } from "node:timers/promises";
import {
  type Context,
  type NativeWatchable,
  type Registry,
  reportError,
  type StoreSelf,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
  type ListedProvider,
  type ModelId,
  type ModelInfo,
  ModelProvider,
  type ProviderId,
  SessionModels,
} from "@earendil-works/pi-roam/v1/providers";
import {
  AgentDoc,
  configure,
  type ConversationDocToken,
  type ConversationId,
  type Cursor,
  hold,
  type WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  type InterfaceHeld,
  type OpenHarness,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import * as workerProviders from "@earendil-works/pi-roam/v1/worker/providers";
import { active, type Group, modelRef, parseModelReference } from "../src/durable/state.ts";
import type { ModelCatalog, ModelReference, ResolvedModel } from "../src/durable/types.ts";
import { errorMessage, isRecord } from "../src/shared/unknown.ts";
import { isConversationKey } from "./report-entry.ts";

type ChatModelAccess = {
  readonly model: (provider: ProviderId, model: ModelId, context: Context) => Promise<unknown>;
};

// The name and version are the ABI. Official Roam 1.12 has no such registry.
const chatModelsToken: Registry<ChatModelAccess, ChatModelAccess | undefined> = {
  kind: "registry",
  name: "pi.providers.chat-models",
  version: 1,
};
function isChatModels(value: unknown): value is typeof chatModelsToken {
  return (
    isRecord(value) &&
    value["kind"] === chatModelsToken.kind &&
    value["name"] === chatModelsToken.name &&
    value["version"] === chatModelsToken.version
  );
}
const exportedChatModels: unknown = Reflect.get(workerProviders, "ChatModels");
const ChatModels = isChatModels(exportedChatModels) ? exportedChatModels : chatModelsToken;

type HeldProvider = InterfaceHeld<typeof ModelProvider>;
type ProviderRow = ListedProvider & { readonly fileKey?: string | undefined };
type CatalogHarness = OpenHarness & { readonly models?: ModelCatalog };
type SavedModel = { model: ModelReference; children: ConversationId[] };
type ChildModels = {
  recover: (open: CatalogHarness, context: Context) => Promise<void>;
  resolve: (
    requested: ModelReference,
    context: Context,
    models: ModelCatalog | undefined,
  ) => Promise<ResolvedModel>;
  prepare: (
    inheritedFrom: ConversationId | undefined,
    context: Context,
    models: ModelCatalog | undefined,
  ) => Promise<void>;
};

function selectProvider(
  requested: string,
  held: readonly HeldProvider[],
  listed: readonly ProviderRow[],
): HeldProvider {
  const rows = new Map(listed.map((row) => [row.provider, row]));
  const live = held.filter(({ ref }) => ref.state.value.kind === "live");
  const name = requested.toLowerCase();
  const matches =
    [
      live.filter(({ thing }) => thing === requested),
      live.filter(({ thing }) => rows.get(thing)?.fileKey === requested),
      live.filter(
        ({ kind, ref }) =>
          kind === requested ||
          kind.split(".").at(-1) === requested ||
          ref.info.value.providerType === requested,
      ),
      live.filter(
        ({ thing, ref }) =>
          rows.get(thing)?.name.toLowerCase() === name ||
          ref.info.value.providerName.toLowerCase() === name,
      ),
    ].find((group) => group.length > 0) ?? [];
  if (matches.length === 0) {
    throw new Error(
      `Unknown model provider "${requested}" in this session. Choose an available provider in the model picker or grant the session Use access.`,
    );
  }
  const usable = matches.filter(
    ({ ref, granted }) => granted.has("use") && withTicks(ref, "use") !== undefined,
  );
  if (usable.length === 0) {
    throw new Error(
      `Model provider "${requested}" is not granted Use in this session. Grant Use or choose another provider.`,
    );
  }
  const available = usable.filter(({ thing }) => rows.has(thing));
  const candidates = available.length === 0 ? usable : available;
  const [provider] = candidates;
  if (provider === undefined || candidates.length > 1) {
    const choices = candidates
      .map(({ thing }) => `${rows.get(thing)?.name ?? requested} (${thing})`)
      .join(", ");
    throw new Error(
      `Model provider "${requested}" is ambiguous: ${choices}. Use the provider's exact ID.`,
    );
  }
  if (provider.ref.info.value.status !== "signedIn") {
    throw new Error(`Sign in again to model provider "${requested}" or choose another provider.`);
  }
  if (!rows.has(provider.thing)) {
    throw new Error(
      `Model provider "${requested}" is not available to this session. Check its model catalog and Use access.`,
    );
  }
  return provider;
}

async function withListedProviders<T>(
  open: OpenHarness,
  context: Context,
  read: (listed: readonly ProviderRow[]) => Promise<T>,
): Promise<T> {
  const workspace = open.objects?.here.info.value.workspace;
  if (workspace === undefined) {
    throw new Error(
      "The session's model providers are not ready. Retry when the session is ready.",
    );
  }
  const ref = hold(SessionModels, { workspace, agents: "own" }, context);
  try {
    await until(ref.complete, (complete) => complete, context);
    const listed = await ref.listed.watch(context);
    try {
      return await read(listed.value.rows);
    } finally {
      await listed.stop();
    }
  } finally {
    ref.release();
  }
}

async function fetchChatModel(
  chat: ChatModelAccess,
  provider: ProviderId,
  model: ModelId,
  context: Context,
): Promise<void> {
  // The providers part attaches alongside our own readiness callback. Its
  // SessionModels hold is independent of the one we use to resolve aliases.
  const deadline = performance.now() + 10_000; // Roam's harness readiness bound.
  for (;;) {
    context.abortSignal?.throwIfAborted();
    try {
      await chat.model(provider, model, context);
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || !isRecord(error) || error["code"] !== "pi.providers.loading") {
        throw error;
      }
      await delay(Math.min(50, remaining), undefined, { signal: context.abortSignal });
    }
  }
}

async function loadModel(
  models: ModelCatalog,
  requested: ModelReference,
  provider: HeldProvider,
  chat: ChatModelAccess | undefined,
  context: Context,
  allowSuffix: boolean,
): Promise<ResolvedModel> {
  const exact = { provider: provider.thing, modelId: requested.modelId };
  const loaded = models.getModel(exact.provider, exact.modelId);
  if (loaded !== undefined) {
    return { model: exact, target: loaded };
  }

  const watch = await provider.ref.models.watch(context);
  let selected: ResolvedModel;
  let offered: ModelInfo | undefined;
  try {
    const rows = watch.value.rows;
    selected = allowSuffix
      ? modelRef(exact, { getModel: (_id, model) => rows.find((row) => row.model === model) })
      : { model: exact };
    offered = rows.find((row) => row.model === selected.model.modelId);
  } finally {
    await watch.stop();
  }
  if (offered === undefined) {
    throw new Error(
      `Model "${selected.model.modelId}" is not offered by "${requested.provider}". Choose a chat model from the session's model picker.`,
    );
  }
  const cached = models.getModel(provider.thing, offered.model);
  if (cached !== undefined) {
    return { ...selected, target: cached };
  }
  if (chat === undefined) {
    throw new Error(
      `Model "${requested.provider}/${offered.model}" is not loaded. This Roam worker cannot load chat models on demand; select the model in the session first or use an already loaded model.`,
    );
  }
  try {
    await fetchChatModel(chat, provider.thing, offered.model, context);
  } catch (error) {
    context.abortSignal?.throwIfAborted();
    throw new Error(
      `Cannot load model "${requested.provider}/${offered.model}": ${errorMessage(error)}. Check the provider's Use access or choose another model.`,
      { cause: error },
    );
  }
  const target = models.getModel(provider.thing, offered.model);
  if (target === undefined) {
    throw new Error(
      `Model "${requested.provider}/${offered.model}" is not available in this worker. Check that the provider is signed in and enabled for this session.`,
    );
  }
  return { ...selected, target };
}

function placementModel(value: unknown, context: Context): ModelReference | undefined {
  if (typeof value !== "string") {
    return;
  }
  try {
    return parseModelReference(value);
  } catch (error) {
    reportError("Cannot restore a Pi Subagents placement model", error, context);
    return undefined;
  }
}

async function missingModels(
  open: OpenHarness,
  group: ConversationDocToken<Group>,
  models: ModelCatalog,
  context: Context,
): Promise<ReadonlyMap<string, SavedModel>> {
  const missing = new Map<string, SavedModel>();
  function add(model: ModelReference, child?: ConversationId) {
    if (models.getModel(model.provider, model.modelId) !== undefined) {
      return;
    }
    const key = `${model.provider}/${model.modelId}`;
    let saved = missing.get(key);
    if (saved === undefined) {
      saved = { model, children: [] };
      missing.set(key, saved);
    }
    if (child !== undefined) {
      saved.children.push(child);
    }
  }
  for (let cursor: Cursor | undefined; ;) {
    const page = await open.durable.commit((tx) => tx.scanConversations({}, 100, cursor), context);
    for (const { id, owner } of page.items) {
      if (owner !== undefined) {
        continue;
      }
      const saved = await open.durable.snapshot(group, id, context);
      if (saved === undefined) {
        continue;
      }
      for (const [key, { latestRunId }] of Object.entries(saved.children)) {
        const run = saved.runs[latestRunId];
        // Active children may resume saved work after restart.
        if (!isConversationKey(key) || run === undefined || !active(run)) {
          continue;
        }
        const child = conversationId(key);
        // A cwd + model continuation records its resolved target in the receipt
        // before the reporter can finish the move and update AgentDoc.
        const placement =
          run.status === "pending"
            ? placementModel(saved.receipts[latestRunId]?.["model"], context)
            : undefined;
        if (placement !== undefined) {
          add(placement);
        }
        const model = (await open.durable.snapshot(AgentDoc, child, context))?.model;
        if (model !== undefined) {
          add(model, child);
        }
      }
    }
    if (page.next === undefined) {
      return missing;
    }
    cursor = page.next;
  }
}

export function childModels(
  self: StoreSelf,
  runtime: NativeWatchable<WorkerRuntime>,
  harness: NativeWatchable<OpenHarness | undefined>,
  group: ConversationDocToken<Group>,
): ChildModels {
  let held: readonly HeldProvider[] = [];
  thingHarness(self, ModelProvider, (things) => {
    held = things;
    return {};
  });
  const chat = () => runtime.value.host.usableRegistry(ChatModels)?.value;
  const recovered = new WeakSet<OpenHarness>();
  const recovering = new WeakMap<OpenHarness, Promise<boolean>>();
  const isOpen = (open: OpenHarness): boolean => harness.value === open && !open.closing;
  async function restore(
    open: OpenHarness,
    models: ModelCatalog,
    model: ModelReference,
    children: readonly ConversationId[],
    listed: readonly ProviderRow[],
    access: ChatModelAccess | undefined,
    context: Context,
  ): Promise<boolean> {
    if (!isOpen(open)) {
      return false;
    }
    const provider = selectProvider(model.provider, held, listed);
    const resolved = await loadModel(models, model, provider, access, context, false);
    if (!isOpen(open)) {
      return false;
    }
    if (resolved.model.provider !== model.provider) {
      // Repair model references written with a coding-agent slug by older workers.
      await open.durable.commit(async (tx) => {
        for (const id of children) {
          const current = (await tx.doc(AgentDoc, id)).model;
          if (current?.provider === model.provider && current.modelId === model.modelId) {
            await configure(tx, id, { model: resolved.model });
          }
        }
      }, context);
    }
    return isOpen(open);
  }
  async function recoverPass(
    open: CatalogHarness,
    models: ModelCatalog,
    access: ChatModelAccess,
    context: Context,
  ): Promise<boolean> {
    const missing = await missingModels(open, group, models, context);
    if (!isOpen(open)) {
      return false;
    }
    const complete =
      missing.size === 0 ||
      (await withListedProviders(open, context, async (listed) => {
        let restored = true;
        for (const { model, children } of missing.values()) {
          if (!isOpen(open)) {
            return false;
          }
          try {
            if (!(await restore(open, models, model, children, listed, access, context))) {
              restored = false;
            }
          } catch (error) {
            context.abortSignal?.throwIfAborted();
            restored = false;
            reportError("Cannot restore a Pi Subagents model", error, context);
          }
        }
        return restored && isOpen(open);
      }));
    if (complete && isOpen(open)) {
      recovered.add(open);
    }
    return complete;
  }
  // Fitch exposes the catalog before the resumed scheduler starts. Official Roam
  // exposes it to tools, but does not support on-demand recovery.
  async function recover(open: CatalogHarness, context: Context): Promise<void> {
    if (!isOpen(open) || recovered.has(open)) {
      return;
    }
    const existing = recovering.get(open);
    if (existing !== undefined) {
      await existing;
      return;
    }
    const access = chat();
    const { models } = open;
    if (access === undefined || models === undefined) {
      return;
    }
    const pass = recoverPass(open, models, access, context).finally(() => {
      if (recovering.get(open) === pass) {
        recovering.delete(open);
      }
    });
    recovering.set(open, pass);
    await pass;
  }
  return {
    recover,
    async resolve(
      requested: ModelReference,
      context: Context,
      models: ModelCatalog | undefined,
    ): Promise<ResolvedModel> {
      const open = harness.value;
      if (open === undefined || !isOpen(open)) {
        throw new Error("The Roam harness is not open.");
      }
      if (models === undefined) {
        throw new Error("The session's model catalog is not ready. Reopen the session and retry.");
      }
      const resolved = await withListedProviders(open, context, (listed) => {
        if (!isOpen(open)) {
          throw new Error("The Roam harness is not open.");
        }
        return loadModel(
          models,
          requested,
          selectProvider(requested.provider, held, listed),
          chat(),
          context,
          true,
        );
      });
      if (!isOpen(open)) {
        throw new Error("The Roam harness is not open.");
      }
      return resolved;
    },
    async prepare(
      inheritedFrom: ConversationId | undefined,
      context: Context,
      toolModels: ModelCatalog | undefined,
    ): Promise<void> {
      const open: CatalogHarness | undefined = harness.value;
      if (open === undefined || !isOpen(open)) {
        throw new Error("The Roam harness is not open.");
      }
      // Retry a transient startup refusal for this child, without reaching
      // other providers or waiting for unrelated work to rehydrate.
      const models = toolModels ?? open.models;
      if (inheritedFrom === undefined || models === undefined) {
        return;
      }
      const model = (await open.durable.snapshot(AgentDoc, inheritedFrom, context))?.model;
      if (!isOpen(open)) {
        throw new Error("The Roam harness is not open.");
      }
      if (model !== undefined && models.getModel(model.provider, model.modelId) === undefined) {
        await withListedProviders(open, context, async (listed) => {
          if (!isOpen(open)) {
            throw new Error("The Roam harness is not open.");
          }
          await restore(open, models, model, [inheritedFrom], listed, chat(), context);
        });
        if (!isOpen(open)) {
          throw new Error("The Roam harness is not open.");
        }
      }
    },
  };
}
