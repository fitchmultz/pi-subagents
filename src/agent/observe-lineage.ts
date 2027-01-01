import * as path from "node:path";
import { successorSchema, terminalEntryId, type Launch, type Result } from "./contracts.ts";
import { sameTranscriptEnd, type ObserverRow, type TranscriptEnd } from "./observe-model.ts";
import { read, runDirectory, savedLaunch } from "./storage.ts";

function transcriptEnd(
  entryId: string | undefined,
  endedAt: number | undefined,
  successor: Launch,
): TranscriptEnd {
  const settledBefore = endedAt === undefined ? undefined : endedAt + 1;
  // Without an entry or byte boundary, exclude the next launch's millisecond.
  return {
    entryId,
    before: Math.min(settledBefore ?? Infinity, successor.createdAt),
    prefix: successor.predecessorJournalPrefix,
    settledBefore,
  };
}

export function continues(previous: Launch, next: Launch): boolean {
  return (
    previous.id !== next.id &&
    next.predecessor === previous.id &&
    next.rootId === previous.rootId &&
    next.sessionId === previous.sessionId &&
    next.sessionFile === previous.sessionFile
  );
}

export function readSuccessorId(base: string, id: string): string | undefined {
  return read(path.join(runDirectory(base, id), "successor.json"), successorSchema)?.id;
}

export function watchTranscriptEnd(
  base: string,
  launch: Launch,
  row: ObserverRow | undefined,
  loadResult: () => Result | undefined,
): TranscriptEnd | undefined {
  if (row?.transcriptEnd !== undefined || row?.live === true) {
    return row.transcriptEnd;
  }
  // A direct jump can precede roster hydration. Read its specific link and receipt,
  // rather than asking for another inventory or indexing the journal twice.
  const successorId = row?.successorId ?? readSuccessorId(base, launch.id);
  if (successorId === undefined) {
    return;
  }
  const next = savedLaunch(base, successorId, launch.owner);
  if (!continues(launch, next)) {
    return;
  }
  if (row !== undefined) {
    return transcriptEnd(row.terminalEntryId, row.endedAt, next);
  }
  const result = loadResult();
  return transcriptEnd(terminalEntryId(result), result?.endedAt, next);
}

export function lineageChanged(
  previous: ObserverRow | undefined,
  next: ObserverRow | undefined,
): boolean {
  const related =
    previous?.predecessorId ?? previous?.successorId ?? next?.predecessorId ?? next?.successorId;
  const inputs = [
    "predecessorId",
    "successorId",
    "terminalEntryId",
    "endedAt",
    "createdAt",
    "status",
  ] as const;
  return related !== undefined && inputs.some((key) => previous?.[key] !== next?.[key]);
}

function projectContinuation(
  row: ObserverRow,
  next: ObserverRow | undefined,
  nextLaunch: Launch | undefined,
): ObserverRow {
  const continuedBy = next?.id;
  const completedContinuationId =
    next?.status === "completed" ? next.id : next?.completedContinuationId;
  const end =
    next === undefined || nextLaunch === undefined
      ? undefined
      : transcriptEnd(row.terminalEntryId, row.endedAt, nextLaunch);
  return row.continuedBy === continuedBy &&
    row.completedContinuationId === completedContinuationId &&
    sameTranscriptEnd(row.transcriptEnd, end)
    ? row
    : { ...row, continuedBy, completedContinuationId, transcriptEnd: end };
}

/** Project just the changed lineages from the active inventory. Never reopen history to do it. */
export function reconcileLineage(
  changes: ReadonlySet<string>,
  rows: ReadonlyMap<string, ObserverRow>,
  launch: (id: string) => Launch | undefined,
  replace: (row: ObserverRow) => void,
): void {
  for (const id of changes) {
    const seen = new Set<string>();
    let row = rows.get(id);
    while (row !== undefined && !seen.has(row.id)) {
      seen.add(row.id);
      const { predecessorId, successorId } = row;
      const previous = launch(row.id);
      const nextLaunch = successorId === undefined ? undefined : launch(successorId);
      const next =
        previous !== undefined && nextLaunch !== undefined && continues(previous, nextLaunch)
          ? rows.get(nextLaunch.id)
          : undefined;
      const projected = projectContinuation(row, next, nextLaunch);
      if (projected !== row) {
        replace(projected);
      }
      row = predecessorId === undefined ? undefined : rows.get(predecessorId);
    }
  }
}
