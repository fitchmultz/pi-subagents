import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { getDeferredEntry } from "../shared/session-entries.ts";
import type { CompletedJob, ParentEdits } from "./overseer-mutations.ts";
import { isTerminalJobStatus, watcherCompletions } from "./overseer-watcher-evidence.ts";

function stringIds(data: unknown): string[] {
  return isUnknownArray(data) ? data.filter((id) => typeof id === "string") : [];
}

function messageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return isUnknownArray(content)
    ? content
        .flatMap((block) =>
          isRecord(block) && block.type === "text" && typeof block.text === "string"
            ? [block.text]
            : [],
        )
        .join("\n")
    : "";
}

export function completedJobsFromDetails(details: unknown): CompletedJob[] {
  if (!isRecord(details)) {
    return [];
  }
  const jobs = isUnknownArray(details.jobs) ? details.jobs : [details];
  return jobs.flatMap((job) => {
    if (
      !isRecord(job) ||
      typeof job.id !== "string" ||
      (typeof job.finishedAt !== "string" && !isTerminalJobStatus(job.status))
    ) {
      return [];
    }
    return [{ id: job.id, succeeded: job.status === "succeeded" }];
  });
}

function noticeJobs({
  customType,
  details,
  content,
}: {
  readonly customType?: string | undefined;
  readonly details?: unknown;
  readonly content?: unknown;
}): CompletedJob[] {
  if (customType !== "background-command-complete" || !isRecord(details)) {
    return [];
  }
  const jobs = watcherCompletions(details, messageContent(content)).map(({ id, status }) => ({
    id,
    succeeded: status === "succeeded",
  }));
  const seen = new Set(jobs.map(({ id }) => id));
  const fallback = [
    ...completedJobsFromDetails(details),
    ...stringIds(details.jobIds).map((id) => ({ id, succeeded: false })),
  ];
  for (const job of fallback) {
    if (!seen.has(job.id)) {
      seen.add(job.id);
      jobs.push(job);
    }
  }
  return jobs;
}

function receiptJobs(entry: SessionBoundaryDraft | SessionEntry | MessageEndEvent): CompletedJob[] {
  if (entry.type === "custom" && entry.customType === "background-command-receipt") {
    return stringIds(entry.data).map((id) => ({ id, succeeded: false }));
  }
  if (entry.type === "custom_message") {
    return noticeJobs(entry);
  }
  if (entry.type === "message" || entry.type === "message_end") {
    const { message } = entry;
    if (message.role === "custom") {
      return noticeJobs(message);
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
  const sync = onJobCompletion(pi, (jobs, ctx) => edits?.completed(jobs, ctx));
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
    jobs: readonly CompletedJob[],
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
    jobs: readonly CompletedJob[],
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    const unseen: CompletedJob[] = [];
    const batch = new Set<string>();
    for (const job of jobs) {
      if (seen.has(job.id) || batch.has(job.id)) {
        continue;
      }
      batch.add(job.id);
      unseen.push(job);
    }
    if (unseen.length === 0) {
      return;
    }
    await complete(unseen, ctx, signal);
    for (const { id } of unseen) {
      seen.add(id);
    }
  };
  pi.on("session_start", () => {
    seen = new Set();
    lastEntryId = null;
  });
  pi.on("message_end", (event, ctx) => {
    const jobs = receiptJobs(event);
    if (jobs.length > 0) {
      return dispatch(jobs, ctx).catch(() => undefined);
    }
    return;
  });
  return async (ctx, entries = [], signal) => {
    const jobs: CompletedJob[] = [];
    for (const entry of entries) {
      jobs.push(...receiptJobs(entry));
    }
    const leafId = ctx.sessionManager.getLeafId();
    if (leafId !== lastEntryId) {
      let id: string | null = leafId;
      while (id !== null && id !== lastEntryId) {
        const entry = getDeferredEntry(ctx.sessionManager, id);
        if (entry === undefined) {
          break;
        }
        jobs.push(...receiptJobs(entry));
        id = entry.parentId;
      }
    }
    await dispatch(jobs, ctx, signal);
    lastEntryId = leafId;
  };
}
