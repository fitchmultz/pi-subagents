import * as fs from "node:fs";
import { JsonProjection, type Projection, type StringChunk } from "./json-projection.ts";
import { errorDescription, isRecord, type UnknownRecord } from "./unknown.ts";

export interface JournalRecord {
  readonly value: UnknownRecord;
  readonly start: number;
  readonly end: number;
}
export type JournalPolicy = "strict" | "live" | "inspect";
export interface JournalOptions {
  readonly policy?: JournalPolicy;
  readonly requireNewline?: boolean;
  readonly start?: number;
  readonly end?: number;
  readonly firstRecordOnly?: boolean;
  readonly stringChunk?: StringChunk | undefined;
}

type RecordState =
  | { readonly kind: "blank" | "reading" }
  | { readonly kind: "invalid"; readonly error: unknown };

function hasNonWhitespace(bytes: Buffer): boolean {
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    if (byte !== 9 && byte !== 10 && byte !== 13 && byte !== 32) {
      return true;
    }
  }
  return false;
}

/** Byte-framed JSONL. Publication framing is independent of malformed-record tolerance. */
export class JournalFrames {
  private projection: JsonProjection;
  private decoder = new TextDecoder("utf8", { fatal: true });
  private state: RecordState = { kind: "blank" };
  private start: number;
  offset: number;
  private readonly policy: JournalPolicy;
  private readonly requireNewline: boolean;
  private readonly select: Projection;
  private readonly record: (record: JournalRecord) => void;
  private readonly options: JournalOptions;
  constructor(
    select: Projection,
    record: (record: JournalRecord) => void,
    options: JournalOptions = {},
  ) {
    this.select = select;
    this.record = record;
    this.options = options;
    this.policy = options.policy ?? "strict";
    this.requireNewline = options.requireNewline ?? this.policy === "live";
    this.start = options.start ?? 0;
    this.offset = this.start;
    this.projection = this.newProjection();
  }
  private newProjection(): JsonProjection {
    return new JsonProjection(this.select, this.options.stringChunk);
  }
  private part(bytes: Buffer): void {
    if (this.state.kind === "invalid") {
      return;
    }
    if (this.state.kind === "blank" && hasNonWhitespace(bytes)) {
      this.state = { kind: "reading" };
    }
    try {
      this.projection.write(this.decoder.decode(bytes, { stream: true }));
    } catch (error) {
      this.state = { kind: "invalid", error };
    }
  }
  private finishRecord(end: number): JournalRecord | undefined {
    if (this.state.kind !== "reading") {
      return undefined;
    }
    try {
      this.projection.write(this.decoder.decode());
      const value = this.projection.finish();
      if (!isRecord(value)) {
        throw new SyntaxError("JSONL records must be objects");
      }
      return { value, start: this.start, end };
    } catch (error) {
      this.state = { kind: "invalid", error };
      return undefined;
    }
  }
  private commit(end: number): void {
    const start = this.start;
    const record = this.finishRecord(end);
    const state = this.state;
    if (state.kind === "invalid" && this.policy !== "inspect") {
      const { error } = state;
      throw new SyntaxError(`Invalid JSONL record at byte ${start}: ${errorDescription(error)}`, {
        cause: error,
      });
    }
    this.start = end;
    this.projection = this.newProjection();
    if (state.kind === "invalid") {
      this.decoder = new TextDecoder("utf8", { fatal: true });
    } else if (state.kind === "blank") {
      this.decoder.decode();
    }
    this.state = { kind: "blank" };
    if (record) {
      this.record(record);
    }
  }
  write(bytes: Buffer): boolean {
    const offset = this.offset;
    this.offset += bytes.length;
    let from = 0;
    for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, from)) {
      this.part(bytes.subarray(from, newline));
      const sawContent = this.state.kind !== "blank";
      this.commit(offset + newline + 1);
      if (this.options.firstRecordOnly === true && sawContent) {
        this.offset = this.start;
        return true;
      }
      from = newline + 1;
    }
    this.part(bytes.subarray(from));
    return false;
  }
  finish(): number {
    if (this.requireNewline) {
      if (this.policy === "strict" && this.state.kind !== "blank") {
        throw new SyntaxError(`Unpublished JSONL record at byte ${this.start}: newline required`);
      }
    } else if (this.offset > this.start) {
      this.commit(this.offset);
    }
    return this.start;
  }
}

export function scanJournal(
  file: string | number,
  select: Projection,
  record: (record: JournalRecord) => void,
  options: JournalOptions = {},
): number {
  const start = options.start ?? 0;
  if (!Number.isSafeInteger(start) || start < 0) {
    throw new RangeError("Journal start offset must be a non-negative safe integer.");
  }
  const fd = typeof file === "number" ? file : fs.openSync(file, "r");
  try {
    const end = Math.min(options.end ?? Infinity, fs.fstatSync(fd).size);
    if (end <= start) {
      return start;
    }
    const frames = new JournalFrames(select, record, options);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let offset = start; offset < end;) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (count === 0) {
        throw new Error("Journal truncated while reading");
      }
      if (frames.write(buffer.subarray(0, count))) {
        break;
      }
      offset += count;
    }
    return frames.finish();
  } finally {
    if (typeof file !== "number") {
      fs.closeSync(fd);
    }
  }
}

function fullRecord(source: string): UnknownRecord {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    // Do not expose the input excerpt JSON.parse includes in diagnostics.
    throw new SyntaxError("Invalid JSON record");
  }
  if (!isRecord(value)) {
    throw new SyntaxError("Owner records must be objects");
  }
  return value;
}

function parseOwner<T>(file: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new SyntaxError(`Invalid JSON file ${file}: ${errorDescription(error)}`, {
      cause: error,
    });
  }
}

/** Compact owner reads never hydrate transcript arrays or historical output strings. */
export function readJsonProjection(file: string, select?: Projection): UnknownRecord {
  // ponytail: selected frozen schemas and acceptance values fit their consumer's
  // heap, including arbitrary property names; discarded owner messages do not.
  const fd = fs.openSync(file, "r");
  const decoder = new TextDecoder("utf8", { fatal: true });
  try {
    const end = fs.fstatSync(fd).size;
    const bytes = Buffer.allocUnsafe(Math.min(64 * 1024, end));
    let projection: JsonProjection | undefined;
    const parser = () => {
      projection ??= new JsonProjection(select ?? (() => true), undefined, () => Infinity);
      return projection;
    };
    for (let offset = 0; offset < end;) {
      const count = fs.readSync(fd, bytes, 0, Math.min(bytes.length, end - offset), offset);
      if (count === 0) {
        throw new Error("JSON file truncated while reading");
      }
      const chunk = bytes.subarray(0, count);
      if (select === undefined && count === end) {
        // A complete single-frame record needs no streaming.
        return parseOwner(file, () => fullRecord(decoder.decode(chunk)));
      }
      parseOwner(file, () => parser().write(decoder.decode(chunk, { stream: true })));
      offset += count;
    }
    return parseOwner(file, () => {
      const stream = parser();
      stream.write(decoder.decode());
      const value = stream.finish();
      if (!isRecord(value)) {
        throw new SyntaxError("Owner records must be objects");
      }
      return value;
    });
  } finally {
    fs.closeSync(fd);
  }
}
