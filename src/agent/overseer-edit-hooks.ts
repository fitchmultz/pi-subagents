import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { getDeferredEntry } from "../shared/session-entries.ts";
import type { ParentEdits } from "./overseer-mutations.ts";

function stringIds(data: unknown): string[] {
  return isUnknownArray(data) ? data.filter((id) => typeof id === "string") : [];
}

function noticeIds({ customType, details }: { customType: string; details?: unknown }): string[] {
  return customType === "background-command-complete" && isRecord(details)
    ? stringIds(details.jobIds)
    : [];
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "unknown"]);

export function isTerminalJobStatus(value: unknown): value is string {
  return typeof value === "string" && TERMINAL_STATUSES.has(value);
}

export function completedJobsFromDetails(details: unknown): string[] {
  if (!isRecord(details)) {
    return [];
  }
  const jobs = isUnknownArray(details.jobs) ? details.jobs : [details];
  return jobs.flatMap((job) =>
    isRecord(job) &&
    typeof job.id === "string" &&
    (typeof job.finishedAt === "string" || isTerminalJobStatus(job.status))
      ? [job.id]
      : [],
  );
}

function receiptIds(entry: SessionBoundaryDraft | SessionEntry | MessageEndEvent): string[] {
  if (entry.type === "custom" && entry.customType === "background-command-receipt") {
    return stringIds(entry.data);
  }
  if (entry.type === "custom_message") {
    return noticeIds(entry);
  }
  if (entry.type === "message" || entry.type === "message_end") {
    const { message } = entry;
    if (message.role === "custom") {
      return noticeIds(message);
    }
    if (
      message.role === "toolResult" &&
      message.toolName === "background_command" &&
      !message.isError
    ) {
      return completedJobsFromDetails(message.details);
    }
  }
  return [];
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
  pi.on("message_end", (event, ctx) => {
    const ids = receiptIds(event);
    if (ids.length > 0) {
      return dispatch(ids, ctx).catch(() => undefined);
    }
    return;
  });
  return async (ctx, entries = [], signal) => {
    const ids: string[] = [];
    for (const entry of entries) {
      ids.push(...receiptIds(entry));
    }
    const leafId = ctx.sessionManager.getLeafId();
    if (leafId !== lastEntryId) {
      let id: string | null = leafId;
      while (id !== null && id !== lastEntryId) {
        const entry = getDeferredEntry(ctx.sessionManager, id);
        if (entry === undefined) {
          break;
        }
        ids.push(...receiptIds(entry));
        id = entry.parentId;
      }
    }
    await dispatch(ids, ctx, signal);
    lastEntryId = leafId;
  };
}
