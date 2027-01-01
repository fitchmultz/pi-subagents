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

interface LineageProjection {
  readonly row: ObserverRow;
  readonly next: { readonly row: ObserverRow; readonly launch: Launch } | undefined;
}

function completedBy(row: ObserverRow | undefined): string | undefined {
  return row?.status === "completed" ? row.id : row?.completedContinuationId;
}

function projectContinuation(
  { row, next }: LineageProjection,
  completedContinuationId: string | undefined,
): ObserverRow {
  const continuedBy = next?.row.id;
  const end =
    next === undefined ? undefined : transcriptEnd(row.terminalEntryId, row.endedAt, next.launch);
  return row.continuedBy === continuedBy &&
    row.completedContinuationId === completedContinuationId &&
    sameTranscriptEnd(row.transcriptEnd, end)
    ? row
    : { ...row, continuedBy, completedContinuationId, transcriptEnd: end };
}

function inspectLineage(
  row: ObserverRow,
  rows: ReadonlyMap<string, ObserverRow>,
  launch: (id: string) => Launch | undefined,
): LineageProjection {
  const next = row.successorId === undefined ? undefined : rows.get(row.successorId);
  if (next === undefined) {
    return { row, next: undefined };
  }
  const previous = launch(row.id);
  const nextLaunch = launch(next.id);
  return {
    row,
    next:
      previous !== undefined && nextLaunch !== undefined && continues(previous, nextLaunch)
        ? { row: next, launch: nextLaunch }
        : undefined,
  };
}

function collectAffected(
  changes: ReadonlySet<string>,
  inspect: (id: string) => LineageProjection | undefined,
): ReadonlySet<string> {
  const directlyAffected = new Set<string>(changes);
  for (const id of changes) {
    const predecessor = inspect(id)?.row.predecessorId;
    if (predecessor !== undefined) {
      directlyAffected.add(predecessor);
    }
  }

  const affected = new Set(directlyAffected);
  const propagated = new Set<string>();
  for (const id of directlyAffected) {
    let current = inspect(id);
    if (
      current === undefined ||
      completedBy(current.next?.row) === current.row.completedContinuationId
    ) {
      continue;
    }
    // Only an inherited completion can affect more distant attempts. Collect its
    // path before projecting, so changes on either side of an unchanged gap
    // still finalize in successor-first order.
    while (current.row.status !== "completed") {
      const currentId: string = current.row.id;
      const predecessorId = current.row.predecessorId;
      if (predecessorId === undefined || propagated.has(currentId)) {
        break;
      }
      propagated.add(currentId);
      current = inspect(predecessorId);
      if (current?.next?.row.id !== currentId) {
        break;
      }
      affected.add(predecessorId);
    }
  }
  return affected;
}

function finalizeLineage(
  current: LineageProjection,
  visiting: ReadonlySet<string>,
  finalized: ReadonlyMap<string, ObserverRow>,
): ObserverRow {
  const next = current.next?.row;
  // A corrupt loop has no settled end to inherit across its back edge.
  const resolved =
    next !== undefined && (next.status === "completed" || !visiting.has(next.id))
      ? (finalized.get(next.id) ?? next)
      : undefined;
  return projectContinuation(current, completedBy(resolved));
}

/** Project just the changed lineages from the active inventory. Never reopen history to do it. */
export function reconcileLineage(
  changes: ReadonlySet<string>,
  rows: ReadonlyMap<string, ObserverRow>,
  launch: (id: string) => Launch | undefined,
  replace: (row: ObserverRow) => void,
): void {
  const projections = new Map<string, LineageProjection>();
  const inspect = (id: string): LineageProjection | undefined => {
    const known = projections.get(id);
    if (known !== undefined) {
      return known;
    }
    const row = rows.get(id);
    if (row === undefined) {
      return undefined;
    }
    const projection = inspectLineage(row, rows, launch);
    projections.set(id, projection);
    return projection;
  };
  const affected = collectAffected(changes, inspect);
  const finalized = new Map<string, ObserverRow>();
  const visiting = new Set<string>();
  const stack: LineageProjection[] = [];
  for (const id of affected) {
    let currentId: string | undefined = id;
    while (
      currentId !== undefined &&
      affected.has(currentId) &&
      !finalized.has(currentId) &&
      !visiting.has(currentId)
    ) {
      const current = projections.get(currentId);
      if (current === undefined) {
        break;
      }
      visiting.add(currentId);
      stack.push(current);
      const next = current.next?.row;
      currentId = next?.status === "completed" ? undefined : next?.id;
    }
    for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
      const { row } = current;
      const projected = finalizeLineage(current, visiting, finalized);
      if (projected !== row) {
        replace(projected);
      }
      visiting.delete(row.id);
      finalized.set(row.id, projected);
    }
  }
}
