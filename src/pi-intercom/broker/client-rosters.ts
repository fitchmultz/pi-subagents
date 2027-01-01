import { isRecord, isUnknownArray, type UnknownRecord } from "../../shared/unknown.ts";
import {
  normalizeSessionInfo,
  type RankedSession,
  type RosterVersion,
  type SessionInfo,
} from "../types.ts";
import { safeLabel } from "../validation.ts";

export function parseSessionsFrame(brokerMessage: UnknownRecord): {
  readonly requestId: string;
  readonly sessions: readonly unknown[];
  readonly more: boolean;
  readonly error: string | undefined;
  readonly roster: unknown;
} {
  const { requestId, sessions, more, error, roster } = brokerMessage;
  if (
    typeof requestId !== "string" ||
    !isUnknownArray(sessions) ||
    (more !== undefined && typeof more !== "boolean") ||
    (error !== undefined && typeof error !== "string") ||
    (roster !== undefined && more !== false)
  ) {
    throw new Error("Invalid sessions message");
  }
  return { requestId, sessions, more: more === true, error, roster };
}

function readSession(row: unknown): SessionInfo {
  const info = normalizeSessionInfo(row);
  if (info === null) {
    throw new Error("Invalid session snapshot");
  }
  return info;
}

export function appendSessions(
  target: SessionInfo[],
  sessions: readonly unknown[],
  version: unknown,
): void {
  if (version !== undefined) {
    throw new Error("Unexpected roster response");
  }
  for (const row of sessions) {
    target.push(readSession(row));
  }
}

function readVersion(value: unknown): RosterVersion {
  if (
    !isRecord(value) ||
    typeof value["revision"] !== "number" ||
    !Number.isSafeInteger(value["revision"]) ||
    value["revision"] < 0 ||
    typeof value["delta"] !== "boolean"
  ) {
    throw new Error("Invalid roster version");
  }
  return { revision: value["revision"], delta: value["delta"] };
}

interface RankedSnapshot {
  readonly revision: number;
  readonly ordered: readonly RankedSession[];
}

class RosterRead {
  private readonly updated: RankedSession[] = [];
  private readonly changed = new Set<string>();
  private readonly unranked: SessionInfo[] = [];
  private readonly base: RankedSnapshot | undefined;
  private readonly project: boolean;
  private readonly commit: (snapshot: RankedSnapshot | undefined) => void;
  private removals = false;

  constructor(
    base: RankedSnapshot | undefined,
    project: boolean,
    commit: (snapshot: RankedSnapshot | undefined) => void,
  ) {
    this.base = base;
    this.project = project;
    this.commit = commit;
  }

  get revision(): number | undefined {
    return this.base?.revision;
  }

  private change(id: string): void {
    if (this.changed.has(id)) {
      throw new Error("Duplicate roster change");
    }
    this.changed.add(id);
  }

  append(rows: readonly unknown[]): void {
    for (const row of rows) {
      if (typeof row === "string" && safeLabel(row)) {
        this.change(row);
        this.removals = true;
      } else if (isUnknownArray(row)) {
        const [order, value] = row;
        if (
          row.length !== 2 ||
          typeof order !== "number" ||
          !Number.isSafeInteger(order) ||
          order <= 0
        ) {
          throw new Error("Invalid roster order");
        }
        const info = readSession(value);
        this.change(info.id);
        this.updated.push([order, info]);
      } else {
        this.unranked.push(readSession(row));
      }
    }
  }

  finish(version: unknown): SessionInfo[] {
    if (version === undefined) {
      if (this.changed.size > 0) {
        throw new Error("Missing roster version");
      }
      this.commit(undefined);
      return this.unranked;
    }
    const { revision, delta } = readVersion(version);
    if (
      (!this.project && this.unranked.length > 0) ||
      (delta ? this.base === undefined || revision < this.base.revision : this.removals)
    ) {
      throw new Error("Invalid roster version");
    }
    const ordered = this.merged(delta ? this.base?.ordered : undefined);
    if (ordered.some(([order], i) => i > 0 && order === ordered[i - 1]?.[0])) {
      throw new Error("Duplicate roster order");
    }
    this.commit({ revision, ordered });
    return [...ordered.map(([, row]) => row), ...this.unranked];
  }

  private merged(base: RankedSnapshot["ordered"] | undefined): RankedSnapshot["ordered"] {
    if (base !== undefined && this.changed.size === 0) {
      return base;
    }
    const rows =
      base === undefined
        ? this.updated
        : [...base.filter(([, row]) => !this.changed.has(row.id)), ...this.updated];
    return rows.sort(([a], [b]) => a - b);
  }
}

type Query = "sibling" | "project";

export class ClientRosters {
  private ranked: Partial<Record<Query, RankedSnapshot | undefined>> = {};
  private conditional: { readonly revision: string; readonly rows: SessionInfo[] } | undefined;
  active: SessionInfo[] | undefined;

  reset(): void {
    this.ranked = {};
    this.conditional = undefined;
    this.active = undefined;
  }

  begin(kind: Query): RosterRead {
    return new RosterRead(this.ranked[kind], kind === "project", (snapshot) => {
      this.ranked[kind] = snapshot;
    });
  }

  get siblingRevision(): string | undefined {
    return this.conditional?.revision;
  }

  conditionalRows(rows: SessionInfo[], revision: unknown): SessionInfo[] {
    if (typeof revision === "string") {
      if (this.conditional?.revision === revision && rows.length === 0) {
        return this.conditional.rows;
      }
      this.conditional = { revision, rows };
    }
    return rows;
  }
}
