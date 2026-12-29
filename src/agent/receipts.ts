import * as fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scanJournal } from "../shared/journal-frames.ts";
import { journalStamp, nativeAppend } from "../shared/native-journal.ts";
import type { Projection } from "../shared/json-projection.ts";
import { getDeferredBranch, getDeferredEntries } from "../shared/session-entries.ts";
import { isRecord, type UnknownRecord } from "../shared/unknown.ts";

const detailFields = new Set(["owner", "id", "completed"]);
const receiptProjection: Projection = (keys) => {
  if (keys.length === 0) {
    return true;
  }
  if (keys[0] === "details") {
    if (keys.length === 1) {
      return true;
    }
    return keys.length === 2 && detailFields.has(String(keys[1])) ? 4096 : false;
  }
  return keys.length === 1 && ["type", "id", "customType", "version"].includes(String(keys[0]))
    ? 4096
    : false;
};

interface ReceiptIndex {
  stamp: string;
  end: number;
  stat: fs.BigIntStats;
  entries: UnknownRecord[];
  completions: Map<string, string | undefined>;
}
const indexes = new Map<string, ReceiptIndex>();
type Prefix = Pick<ReceiptIndex, "end" | "entries" | "completions">;

export function ownedCompletion(
  details: unknown,
  owner: string,
): details is UnknownRecord & { id: string } {
  return (
    isRecord(details) &&
    details.owner === owner &&
    details.completed === true &&
    typeof details.id === "string"
  );
}

function recordCompletionReceipt(journal: Prefix, owner: string, entry: UnknownRecord): void {
  if (entry.type !== "custom_message" || entry.customType !== "agent-completion") {
    return;
  }
  const { details } = entry;
  if (ownedCompletion(details, owner) && !journal.completions.has(details.id)) {
    journal.completions.set(details.id, typeof entry.id === "string" ? entry.id : undefined);
  }
}
function addEntry(journal: Prefix, entry: UnknownRecord) {
  const header = journal.entries.at(0);
  const owner = header?.type === "session" ? header.id : undefined;
  if (typeof owner === "string") {
    recordCompletionReceipt(journal, owner, entry);
  }
  journal.entries.push(entry);
}
function prefix(stat: fs.BigIntStats, cached: ReceiptIndex | undefined): Prefix {
  return cached && nativeAppend(cached.stat, stat, cached.entries[0])
    ? cached
    : { end: 0, entries: [], completions: new Map() };
}
function index(file: string, observed: fs.BigIntStats): ReceiptIndex {
  const cached = indexes.get(file);
  if (cached?.stamp === journalStamp(observed)) {
    return cached;
  }
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const stamp = journalStamp(stat);
    if (cached?.stamp === stamp) {
      return cached;
    }
    const retained = prefix(stat, cached);
    const appended: UnknownRecord[] = [];
    const end = scanJournal(
      fd,
      receiptProjection,
      ({ value }) => {
        appended.push(value);
      },
      {
        policy: "inspect",
        requireNewline: true,
        start: retained.end,
      },
    );
    if (journalStamp(fs.fstatSync(fd, { bigint: true })) !== stamp) {
      throw new Error("Native receipt journal changed while reading.");
    }
    for (const entry of appended) {
      addEntry(retained, entry);
    }
    const result = { ...retained, stamp, end, stat };
    indexes.delete(file);
    indexes.set(file, result);
    if (indexes.size > 8) {
      const oldest = indexes.keys().next().value;
      if (oldest !== undefined) {
        indexes.delete(oldest);
      }
    }
    return result;
  } catch (error) {
    indexes.delete(file);
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

function owned(file: string | undefined, owner: string): ReceiptIndex | undefined {
  const stat =
    file === undefined ? undefined : fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (file === undefined || stat === undefined) {
    return;
  }
  const journal = index(file, stat);
  const header = journal.entries.at(0);
  return header?.type === "session" && header.id === owner ? journal : undefined;
}

function remembered(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): Prefix | undefined {
  const header = manager.getHeader();
  if (header?.id !== owner) {
    return;
  }
  const journal: Prefix = {
    end: 0,
    entries: [],
    completions: new Map(),
  };
  for (const entry of [header, ...getDeferredEntries(manager)]) {
    if (isRecord(entry)) {
      addEntry(journal, entry);
    }
  }
  return journal;
}

export function completionReceipts(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): ReadonlyMap<string, string | undefined> {
  const file = manager.getSessionFile();
  const journal = file === undefined ? remembered(manager, owner) : owned(file, owner);
  return journal?.completions ?? new Map<string, string>();
}

function branchReceipts(
  manager: ExtensionContext["sessionManager"],
  owner: string,
  customType: "agent-escalation" | "overseer-note",
): ReadonlySet<string> {
  const seen = new Set<string>();
  if (manager.getHeader()?.id !== owner) {
    return seen;
  }
  const key = customType === "agent-escalation" ? "escalationId" : "noteId";
  for (const entry of getDeferredBranch(manager)) {
    if (entry.type !== "custom_message" || entry.customType !== customType) {
      continue;
    }
    const { details } = entry;
    if (isRecord(details) && details.owner === owner && typeof details[key] === "string") {
      seen.add(details[key]);
    }
  }
  return seen;
}

export function escalationReceipts(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): ReadonlySet<string> {
  return branchReceipts(manager, owner, "agent-escalation");
}

export function noteReceipts(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): ReadonlySet<string> {
  return branchReceipts(manager, owner, "overseer-note");
}
