import { once } from "node:events";
import * as fs from "node:fs";
import { JournalFrames, type JournalPolicy, type JournalRecord } from "./journal-frames.ts";
import { verifyJournalPrefix, type JournalPrefix } from "./journal-prefix.ts";
import type { Projection, StringChunk } from "./json-projection.ts";
import { nativeProjection } from "./journal-projections.ts";
import type { UnknownRecord } from "./unknown.ts";

/** A selected journal entry is not a complete SDK SessionEntry or Message. */
export interface NativePreview extends UnknownRecord {
  readonly id: string;
  readonly type: string;
  readonly parentId?: string | null | undefined;
  readonly timestamp?: string | undefined;
}
export interface NativeRecord extends JournalRecord {
  readonly value: NativePreview;
}
function preview(
  record: JournalRecord,
  parent: string | null,
  legacy: boolean,
): NativeRecord | undefined {
  const entry = record.value;
  if (typeof entry["type"] !== "string") {
    return undefined;
  }
  const id = typeof entry["id"] === "string" ? entry["id"] : `legacy-${record.start}`;
  const parentId = legacy ? parent : entry["parentId"];
  const value: NativePreview = {
    ...entry,
    type: entry["type"],
    id,
    parentId: typeof parentId === "string" || parentId === null ? parentId : undefined,
    timestamp: typeof entry["timestamp"] === "string" ? entry["timestamp"] : undefined,
  };
  return { value, start: record.start, end: record.end };
}
export class NativeJournal {
  readonly records: NativeRecord[] = [];
  readonly byId = new Map<string, NativeRecord>();
  stamp: string;
  end: number;
  readonly file: string;
  private observed: fs.BigIntStats;
  private offset = 0;
  private prefix?:
    | { marker: JournalPrefix; confirmed: boolean; end?: number | undefined }
    | undefined;
  private readonly policy: JournalPolicy;
  private readonly requireNewline: boolean;
  private readonly frames: JournalFrames;
  private framesError?: Error;
  private readonly pending: NativeRecord[] = [];
  private parent: string | null = null;
  constructor(
    file: string,
    policy: JournalPolicy = "inspect",
    requireNewline = policy === "live",
    options: { readBytes?: number; select?: Projection; prefix?: JournalPrefix | undefined } = {},
  ) {
    this.file = file;
    this.policy = policy;
    this.requireNewline = requireNewline;
    this.limitTo(options.prefix);
    this.frames = new JournalFrames(options.select ?? nativeProjection, (raw) => this.stage(raw), {
      policy,
      requireNewline,
    });
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (policy === "live" ? fs.constants.O_NOFOLLOW : 0),
    );
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      this.observed = stat;
      this.stamp = journalStamp(stat);
      this.end = Number(stat.size);
      this.confirmPrefix(fd, stat);
      this.index(fd, this.indexEnd(options.readBytes ?? Infinity));
      this.publish();
      this.checkInitial(stat, fs.fstatSync(fd, { bigint: true }), policy);
    } finally {
      fs.closeSync(fd);
    }
    if (this.records[0]?.value.type !== "session") {
      throw new Error("Not a readable native Pi session.");
    }
  }
  private stage(raw: JournalRecord): void {
    const header = this.records[0] ?? this.pending[0];
    const record = preview(raw, this.parent, header?.value["version"] === 1);
    if (!record) {
      if (this.policy !== "inspect") {
        throw new SyntaxError(`Native record at byte ${raw.start} requires a type`);
      }
      return;
    }
    if (record.value.type !== "session") {
      this.parent = record.value.id;
    }
    this.pending.push(record);
  }
  private publish(): boolean {
    const changed = this.pending.length > 0;
    for (const record of this.pending) {
      this.records.push(record);
      this.byId.set(record.value.id, record);
    }
    this.pending.length = 0;
    return changed;
  }
  private checkInitial(before: fs.BigIntStats, after: fs.BigIntStats, policy: JournalPolicy): void {
    if (
      journalStamp(after) !== this.stamp &&
      (policy !== "live" || !liveJournalContinuous(before, after, this.records[0]?.value))
    ) {
      throw new Error("Journal changed while indexing; refresh history.");
    }
  }
  private index(fd: number, end: number): void {
    const previousOffset = this.offset;
    let framesTouched = false;
    try {
      const buffer = Buffer.allocUnsafe(65536);
      while (this.offset < end) {
        const count = fs.readSync(
          fd,
          buffer,
          0,
          Math.min(buffer.length, end - this.offset),
          this.offset,
        );
        if (count === 0) {
          throw new Error("Journal truncated while reading");
        }
        framesTouched = true;
        this.frames.write(buffer.subarray(0, count));
        this.offset += count;
      }
      if (this.offset === this.end) {
        framesTouched = true;
        this.frames.finish();
      }
    } catch (cause) {
      this.offset = previousOffset;
      this.pending.length = 0;
      if (!framesTouched) {
        throw cause;
      }
      // The frame parser cannot be rolled back once it has consumed any of the batch.
      this.framesError =
        cause instanceof Error ? cause : new Error("Journal frame failed.", { cause });
      throw this.framesError;
    }
  }
  get indexed(): boolean {
    return this.offset >= this.indexEnd(Infinity);
  }
  get prefixEnd(): number | undefined {
    return this.prefix?.end;
  }
  limitTo(marker: JournalPrefix | undefined): void {
    if (this.prefix?.marker !== marker) {
      this.prefix = marker === undefined ? undefined : { marker, confirmed: false };
    }
  }
  private confirmPrefix(fd: number, stat: fs.BigIntStats): void {
    if (this.prefix !== undefined && !this.prefix.confirmed) {
      this.prefix.end = verifyJournalPrefix(fd, stat, this.prefix.marker);
      this.prefix.confirmed = true;
    }
  }
  private indexEnd(bytes: number): number {
    return Math.min(this.end, this.prefixEnd ?? Infinity, this.offset + bytes);
  }
  private checkGeneration(stat: fs.BigIntStats): void {
    if (
      journalStamp(stat) !== this.stamp &&
      !liveJournalContinuous(this.observed, stat, this.records[0]?.value)
    ) {
      throw new Error("Native journal was replaced or truncated; reopen this conversation.");
    }
  }
  /** Incremental, LF-published indexing. Append work is budgeted independently of paint. */
  refresh(bytes = 256 * 1024): boolean {
    if (this.framesError !== undefined) {
      throw this.framesError;
    }
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const previousEnd = this.end;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      this.checkGeneration(stat);
      this.confirmPrefix(fd, stat);
      if (stat.size === this.observed.size && this.indexed) {
        this.observed = stat;
        this.stamp = journalStamp(stat);
        return false;
      }
      this.end = Number(stat.size);
      this.index(fd, this.indexEnd(bytes));
      this.observed = stat;
      this.stamp = journalStamp(stat);
      return this.publish();
    } catch (error) {
      this.end = previousEnd;
      throw error;
    } finally {
      fs.closeSync(fd);
    }
  }
  /** Project one immutable, published record, including bounded slices of very large strings. */
  async project(
    record: NativeRecord,
    select: Projection,
    stringChunk?: StringChunk,
    signal?: AbortSignal,
  ): Promise<UnknownRecord> {
    if (
      !Number.isSafeInteger(record.start) ||
      !Number.isSafeInteger(record.end) ||
      record.start < 0 ||
      record.end <= record.start
    ) {
      throw new RangeError("Invalid native journal record offsets.");
    }
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let stream: fs.ReadStream | undefined;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      this.checkGeneration(stat);
      if (Number(stat.size) < record.end) {
        throw new Error("Native journal was replaced or truncated.");
      }
      let value: UnknownRecord | undefined;
      const frames = new JournalFrames(
        select,
        (entry) => {
          value = entry.value;
        },
        {
          policy: this.policy,
          requireNewline: this.requireNewline,
          start: record.start,
          stringChunk,
        },
      );
      stream = fs.createReadStream(this.file, {
        fd,
        start: record.start,
        end: record.end - 1,
        highWaterMark: 65536,
        // Keep the descriptor open for the post-read generation check.
        autoClose: false,
        signal,
      });
      for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
        if (!Buffer.isBuffer(chunk)) {
          throw new TypeError("Native journal reads require bytes.");
        }
        frames.write(chunk);
      }
      frames.finish();
      const after = fs.fstatSync(fd, { bigint: true });
      if (
        journalStamp(after) !== journalStamp(stat) &&
        !nativeAppend(stat, after, this.records[0]?.value)
      ) {
        throw new Error("Journal changed while projecting; refresh history.");
      }
      if (!value) {
        throw new Error("Native entry is not published.");
      }
      return value;
    } finally {
      if (stream) {
        if (!stream.closed) {
          await once(stream.destroy(), "close");
        }
      } else {
        fs.closeSync(fd);
      }
    }
  }
  branch(leaf?: string | null): NativeRecord[] {
    if (leaf === null) {
      return [];
    }
    let current =
      leaf !== undefined && leaf !== ""
        ? this.byId.get(leaf)
        : this.records.findLast((record) => record.value.type !== "session");
    const path: NativeRecord[] = [];
    const seen = new Set<string>();
    while (current && current.value.type !== "session") {
      if (seen.has(current.value.id)) {
        throw new Error("Cyclic journal ancestry");
      }
      seen.add(current.value.id);
      path.push(current);
      const parentId = current.value.parentId;
      current = typeof parentId === "string" ? this.byId.get(parentId) : undefined;
    }
    return path.reverse();
  }
}
export type JournalStat = Pick<fs.BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

/** Live v3 writers only append. On ext4 the timestamps can advance before the size does. */
function liveJournalContinuous(
  before: JournalStat,
  after: JournalStat,
  header: UnknownRecord | undefined,
): boolean {
  return (
    header?.["type"] === "session" &&
    header["version"] === 3 &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    after.size >= before.size
  );
}
/** Receipt and usage caches must invalidate on same-size edits. */
export function nativeAppend(
  before: JournalStat,
  after: JournalStat,
  header: UnknownRecord | undefined,
): boolean {
  return after.size > before.size && liveJournalContinuous(before, after, header);
}
export function journalStamp(stat: JournalStat): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
