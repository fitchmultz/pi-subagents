import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { getDeferredEntry } from "../shared/session-entries.ts";
import type { ParentEdits } from "./overseer-mutations.ts";

function jobIdsFromDetails(details: unknown): string[] {
  return isRecord(details) && isUnknownArray(details.jobIds)
    ? details.jobIds.filter((id): id is string => typeof id === "string")
    : [];
}

// Do not load Git observation on the extension startup path or alter admission
// when a parent has no attached children or the checkout cannot be sampled.
export function registerParentEdits(pi: ExtensionAPI, attached: () => string | undefined): void {
  let edits: ParentEdits | undefined;
  const sync = onJobCompletion(pi, (ids, ctx) => edits?.completed(ids, ctx));
  pi.on("session_start", () => {
    edits = undefined;
  });
  pi.on("before_agent_start", (_event, ctx) =>
    edits === undefined ? undefined : sync(ctx).catch(() => undefined),
  );
  pi.on("turn_end", (event, ctx) =>
    edits === undefined ? undefined : sync(ctx, event.entries).catch(() => undefined),
  );
  pi.on("agent_before_settle", (event, ctx) =>
    edits === undefined ? undefined : sync(ctx, event.entries).catch(() => undefined),
  );
  pi.on("tool_call", async (event, ctx) => {
    if (edits !== undefined) {
      await sync(ctx).catch(() => undefined);
    }
    const base = attached();
    if (base === undefined) {
      return;
    }
    const { ParentEdits, mutates } = await import("./overseer-mutations.ts");
    if (!mutates(event.toolName, event.input)) {
      return;
    }
    if (edits?.base !== base) {
      edits = new ParentEdits(base);
    }
    await edits.begin(event, pi, ctx).catch(() => undefined);
  });
  pi.on("tool_result", (event, ctx) => edits?.result(event, ctx).catch(() => undefined));
}

export function onJobCompletion(
  pi: ExtensionAPI,
  complete: (
    ids: readonly string[],
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => Promise<void> | undefined,
): (
  ctx: ExtensionContext,
  entries?: readonly SessionBoundaryDraft[],
  signal?: AbortSignal,
) => Promise<void> {
  let seen = new Set<string>();
  let lastEntryId: string | null = null;
  const dispatch = async (
    ids: readonly string[],
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    const unseen = [...new Set(ids)].filter((id) => !seen.has(id));
    if (unseen.length === 0) {
      return;
    }
    await complete(unseen, ctx, signal);
    for (const id of unseen) {
      seen.add(id);
    }
  };
  pi.on("session_start", () => {
    seen = new Set();
    lastEntryId = null;
  });
  pi.on("message_end", async ({ message }, ctx) => {
    if (message.role === "custom" && message.customType === "background-command-complete") {
      await dispatch(jobIdsFromDetails(message.details), ctx).catch(() => undefined);
    }
  });
  return async (ctx, entries = [], signal) => {
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.type === "custom_message" && entry.customType === "background-command-complete") {
        ids.push(...jobIdsFromDetails(entry.details));
      }
    }
    const leafId = ctx.sessionManager.getLeafId();
    if (leafId !== lastEntryId) {
      let id: string | null = leafId;
      while (id !== null && id !== lastEntryId) {
        const entry = getDeferredEntry(ctx.sessionManager, id);
        if (entry === undefined) {
          break;
        }
        if (entry.type === "custom_message" && entry.customType === "background-command-complete") {
          ids.push(...jobIdsFromDetails(entry.details));
        }
        id = entry.parentId;
      }
    }
    await dispatch(ids, ctx, signal);
    lastEntryId = leafId;
  };
}
