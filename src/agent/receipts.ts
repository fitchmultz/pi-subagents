import * as fs from "node:fs";
import { hash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scanJournal, type JournalRecord } from "../shared/journal-frames.ts";
import { journalStamp, nativeAppend } from "../shared/native-journal.ts";
import type { Projection } from "../shared/json-projection.ts";
import { getDeferredEntries } from "../shared/session-entries.ts";
import { isRecord, isUnknownArray, type UnknownRecord } from "../shared/unknown.ts";
import { writeLiveSnapshotText } from "./storage.ts";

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
  header: UnknownRecord;
  completions: Map<string, string | undefined>;
}
const indexes = new Map<string, ReceiptIndex>();
type Prefix = Pick<ReceiptIndex, "end" | "completions">;
const journalOptions = { policy: "inspect", requireNewline: true } as const;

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

function recordCompletionReceipt(
  completions: Map<string, string | undefined>,
  owner: string,
  entry: UnknownRecord,
): void {
  if (entry.type !== "custom_message" || entry.customType !== "agent-completion") {
    return;
  }
  const { details } = entry;
  if (ownedCompletion(details, owner) && !completions.has(details.id)) {
    completions.set(details.id, typeof entry.id === "string" ? entry.id : undefined);
  }
}

function sidecar(file: string): string {
  return `${file}.agent-completions.json`;
}

const MAX_RECEIPT_CACHE_BYTES = 8 * 1024 * 1024;

function readSidecar(file: string): unknown {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  // Windows lacks these POSIX flags; don't open a link or special file there either.
  if (!(O_NOFOLLOW > 0 && O_NONBLOCK > 0) && !fs.lstatSync(file).isFile()) {
    return;
  }
  // Open non-blocking so a FIFO without a writer can't stall before fstat.
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RECEIPT_CACHE_BYTES) {
      return;
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) {
        return;
      }
      offset += count;
    }
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } finally {
    fs.closeSync(fd);
  }
}

function cachedCompletions(receipts: unknown): Prefix["completions"] | undefined {
  if (!isUnknownArray(receipts)) {
    return;
  }
  const completions = new Map<string, string | undefined>();
  for (const receipt of receipts) {
    if (!isUnknownArray(receipt) || receipt.length !== 2) {
      return;
    }
    const [id, entryId] = receipt;
    if (
      typeof id !== "string" ||
      (entryId !== null && typeof entryId !== "string") ||
      completions.has(id)
    ) {
      return;
    }
    completions.set(id, entryId ?? undefined);
  }
  return completions;
}

function readCachedReceipts(
  file: string,
  owner: string,
  stamp: string,
  start: number,
  size: number,
): Prefix | undefined {
  try {
    const cache = readSidecar(sidecar(file));
    if (!isRecord(cache)) {
      return;
    }
    const { checksum, ...data } = cache;
    const { version, end, receipts } = data;
    if (
      version !== 1 ||
      data.owner !== owner ||
      data.stamp !== stamp ||
      typeof end !== "number" ||
      !Number.isSafeInteger(end) ||
      end < start ||
      end > size ||
      checksum !== hash("sha256", JSON.stringify(data))
    ) {
      return;
    }
    const completions = cachedCompletions(receipts);
    return completions === undefined ? undefined : { end, completions };
  } catch {
    // The native journal remains authoritative if its disposable cache is unreadable.
    return undefined;
  }
}

function cacheReceipts(file: string, owner: string, { stamp, end, completions }: ReceiptIndex) {
  try {
    const payload = JSON.stringify({ version: 1, owner, stamp, end, receipts: [...completions] });
    const checksumField = ',"checksum":"';
    const suffix = '"}\n';
    // Replace the final brace with the checksum field, 64 hex digits, and the suffix.
    const size = Buffer.byteLength(payload) - 1 + checksumField.length + 64 + suffix.length;
    if (size > MAX_RECEIPT_CACHE_BYTES) {
      return;
    }
    const checksum = hash("sha256", payload);
    writeLiveSnapshotText(
      sidecar(file),
      `${payload.slice(0, -1)}${checksumField}${checksum}${suffix}`,
    );
  } catch {
    // A failed write doesn't change the receipts computed from the native journal.
  }
}

function readHeader(fd: number): JournalRecord | undefined {
  let first: JournalRecord | undefined;
  scanJournal(
    fd,
    receiptProjection,
    (record) => {
      first = record;
    },
    { ...journalOptions, firstRecordOnly: true },
  );
  return first;
}

function scanCompletions(
  fd: number,
  owner: string,
  start: number,
  retained?: Prefix["completions"],
): Prefix {
  const completions = new Map(retained);
  const end = scanJournal(
    fd,
    receiptProjection,
    ({ value }) => recordCompletionReceipt(completions, owner, value),
    { ...journalOptions, start },
  );
  return { end, completions };
}

function ownedPrefix(
  fd: number,
  owner: string,
  stat: fs.BigIntStats,
  cached: ReceiptIndex | undefined,
) {
  if (cached !== undefined && nativeAppend(cached.stat, stat, cached.header)) {
    return cached.header.id === owner
      ? { header: cached.header, start: cached.end, retained: cached.completions }
      : undefined;
  }
  const first = readHeader(fd);
  return first?.value.type === "session" && first.value.id === owner
    ? { header: first.value, start: first.end, retained: undefined }
    : undefined;
}

function readIndex(
  fd: number,
  file: string,
  owner: string,
  stat: fs.BigIntStats,
  cached: ReceiptIndex | undefined,
): ReceiptIndex | undefined {
  const stamp = journalStamp(stat);
  const prefix = ownedPrefix(fd, owner, stat, cached);
  if (prefix === undefined) {
    return;
  }
  const { header, start, retained } = prefix;
  const restored =
    cached === undefined
      ? readCachedReceipts(file, owner, stamp, start, Number(stat.size))
      : undefined;
  const indexed = restored ?? scanCompletions(fd, owner, start, retained);
  if (journalStamp(fs.fstatSync(fd, { bigint: true })) !== stamp) {
    throw new Error("Native receipt journal changed while reading.");
  }
  const result = { header, stamp, stat, ...indexed };
  if (restored === undefined) {
    cacheReceipts(file, owner, result);
  }
  return result;
}

function index(file: string, owner: string, observed: fs.BigIntStats): ReceiptIndex | undefined {
  const cached = indexes.get(file);
  if (cached?.stamp === journalStamp(observed)) {
    return cached.header.id === owner ? cached : undefined;
  }
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const stamp = journalStamp(stat);
    if (cached?.stamp === stamp) {
      return cached.header.id === owner ? cached : undefined;
    }
    const result = readIndex(fd, file, owner, stat, cached);
    if (result === undefined) {
      return;
    }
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
  return index(file, owner, stat);
}

function remembered(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): ReadonlyMap<string, string | undefined> | undefined {
  const header = manager.getHeader();
  if (header?.id !== owner) {
    return;
  }
  const completions = new Map<string, string | undefined>();
  for (const entry of getDeferredEntries(manager)) {
    if (isRecord(entry)) {
      recordCompletionReceipt(completions, owner, entry);
    }
  }
  return completions;
}

export function completionReceipts(
  manager: ExtensionContext["sessionManager"],
  owner: string,
): ReadonlyMap<string, string | undefined> {
  const file = manager.getSessionFile();
  const completions =
    file === undefined ? remembered(manager, owner) : owned(file, owner)?.completions;
  return completions ?? new Map<string, string>();
}
