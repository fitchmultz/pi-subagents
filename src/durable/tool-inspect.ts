import { active, answerText, pageBytes, runActivity, utf8, type Group, type Run } from "./state.ts";
import {
  fitsInspectReply,
  identity,
  inspectByteBudget,
  reply,
  type Control,
  type Engine,
} from "./tool-core.ts";
import type { Json, ToolExecutionResult, Tx } from "./types.ts";

export type InspectSnapshot = {
  readonly inspect: {
    readonly run: Run;
    readonly value: string;
    readonly activity: Pick<Run, "turns" | "compactions">;
    readonly now: number;
  };
};

function elapsed(run: Run, now: number): { elapsedMs?: number } {
  const { startedAt, endedAt } = run;
  const end = endedAt ?? (active(run) ? now : undefined);
  return startedAt === undefined || end === undefined
    ? {}
    : { elapsedMs: Math.max(0, end - startedAt) };
}

// Project known fields so saved runs cannot leak removed or private metadata.
const summaryFields = [
  "runId",
  "conversationId",
  "name",
  "anchorId",
  "reporterId",
  "status",
  "readOnly",
  "handled",
  "rootId",
  "context",
  "model",
  "cwd",
  "thinking",
  "turns",
  "compactions",
  "submissionId",
  "answerEntryId",
  "reason",
  "predecessor",
  "successor",
  "drainingBefore",
  "yieldAborted",
  "usageEnd",
  "usageOverlapped",
] as const satisfies readonly (keyof Run)[];

function runFields(run: Run, fields: readonly (keyof Run)[]) {
  return Object.fromEntries(
    fields.flatMap((key) => {
      const value = run[key];
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
}

function snapshot(run: Run, now: number) {
  return {
    ...runFields(run, [...summaryFields, "changedFiles", "secondary"]),
    ...elapsed(run, now),
  };
}

function listRow(run: Run, now: number) {
  return {
    ...runFields(run, summaryFields),
    ...elapsed(run, now),
    ...(run.changedFiles === undefined ? {} : { changedFileCount: run.changedFiles.length }),
  };
}

export function listRuns(
  group: Group,
  action: "list" | "unhandled",
  args: Control,
  now: number,
): ToolExecutionResult {
  const runs = Object.values(group.runs)
    .filter((run) => action === "list" || (!active(run) && !run.handled))
    .sort((left, right) => {
      const activeDiff = Number(active(right)) - Number(active(left));
      return activeDiff === 0 ? right.runId - left.runId : activeDiff;
    });
  const offset = args.offset ?? 0;
  const length = Math.min(200, Math.max(1, args.length ?? 50));
  const end = offset + length;
  const nextOffset = end < runs.length ? end : undefined;
  return reply(
    {
      runs: runs.slice(offset, end).map((run) => listRow(run, now)),
      offset,
      total: runs.length,
      ...(nextOffset === undefined ? {} : { nextOffset }),
    },
    { action, total: runs.length },
  );
}

function shortenInspectHeader(
  metadata: Record<string, Json>,
  fits: (header: Record<string, Json>) => boolean,
): Record<string, Json> {
  const header: Record<string, Json> = { ...metadata, metadataTruncated: true };
  // Prefer trimming detail before dropping identity fields.
  const groups = [["changedFiles", "reason"], ["secondary"], ["name", "cwd", "model"]];
  for (const group of groups) {
    const fields = group.flatMap((key) => {
      const value = header[key];
      return value === undefined ? [] : [{ key, bytes: utf8.encode(JSON.stringify(value)).length }];
    });
    for (const { key } of fields.sort((a, b) => b.bytes - a.bytes)) {
      delete header[key];
      if (fits(header)) {
        return header;
      }
    }
  }
  return header;
}

function cloneRun(run: Run): Run {
  return {
    ...run,
    ...(run.changedFiles === undefined ? {} : { changedFiles: [...run.changedFiles] }),
    ...(run.secondary === undefined
      ? {}
      : { secondary: run.secondary.map((entry) => ({ ...entry })) }),
    ...(run.usageEnd === undefined ? {} : { usageEnd: { ...run.usageEnd } }),
  };
}

export async function inspectSnapshot(
  engine: Engine,
  tx: Tx,
  run: Run,
  now: number,
): Promise<InspectSnapshot> {
  const value =
    run.answerEntryId === undefined
      ? ""
      : await answerText(engine.p, tx, run.conversationId, run.answerEntryId);
  const activity = active(run) ? await runActivity(engine.p, tx, run) : {};
  return { inspect: { run: cloneRun(run), value, activity, now } };
}

export function formatInspect(
  engine: Engine,
  { run, value, activity, now }: InspectSnapshot["inspect"],
  args: Control,
): ToolExecutionResult {
  const bytes = utf8.encode(value);
  const metadata = { ...snapshot(run, now), ...activity };
  const renderPage = (page: ReturnType<typeof pageBytes>, header: Record<string, Json>) => {
    const truncated = page.endOffset < page.length;
    const endSuffix =
      args.endOffset !== undefined && page.endOffset < args.endOffset
        ? ` endOffset=${args.endOffset}`
        : "";
    const range = {
      offset: page.offset,
      endOffset: page.endOffset,
      length: page.length,
      truncated,
      ...(truncated
        ? {
            nextOffset: page.endOffset,
            guidance: `Text truncated at byte ${page.endOffset} of ${page.length}; continue with ${engine.plan.toolNames.agentRuns} inspect runId=${run.runId} offset=${page.endOffset}${endSuffix}.`,
          }
        : {}),
    };
    return reply(
      { ...header, ...range, text: page.text },
      {
        action: "inspect",
        ...identity(run),
        status: run.status,
        ...range,
        ...(page.text === "" ? {} : { text: page.text }),
      },
    );
  };
  const render = (length: number, details: Record<string, Json>) =>
    renderPage(pageBytes(bytes, { ...args, length }), details);
  const length = inspectByteBudget(args.length);
  let result = render(length, metadata);
  if (fitsInspectReply(result)) {
    return result;
  }
  // JSON escaping can make a UTF-8 page larger than its raw byte range.
  const remaining = Math.min(bytes.length, args.endOffset ?? bytes.length) - (args.offset ?? 0);
  let low = 1;
  let high = Math.min(length - 1, remaining);
  let header: Record<string, Json> = metadata;
  result = render(low, header);
  if (!fitsInspectReply(result)) {
    header = shortenInspectHeader(metadata, (candidate) =>
      fitsInspectReply(render(low, candidate)),
    );
    result = render(low, header);
  }
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = render(middle, header);
    if (fitsInspectReply(candidate)) {
      result = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return result;
}
