import * as fs from "node:fs";
import { COMPACT_PREVIEW_LINES } from "../shared/compact-card-preview.ts";
import { NativeJournal, type NativeRecord } from "../shared/native-journal.ts";
import { JOURNAL_CONTENT_PREVIEW_UNITS, nativeProjection } from "../shared/journal-projections.ts";
import type { Projection } from "../shared/json-projection.ts";
import { isRecord, isUnknownArray, recordAt, type UnknownRecord } from "../shared/unknown.ts";
import type { TranscriptEnd } from "./observe-model.ts";
import { toolTarget, toolTargetFieldLimit, type ToolTarget } from "./observe-tool-target.ts";

export function plainText(value: string, length = 512): string {
  const points = Array.from(value.slice(0, Math.max(0, length) * 2));
  if (points.length > length) {
    points.length = length;
  }
  return points
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159) ? " " : char;
    })
    .join("");
}
function intercomDetailsProjection(keys: readonly (string | number)[]): boolean | number {
  if (keys.length === 2) {
    return 64;
  }
  if (keys.length === 3) {
    if (keys[2] === "accepted" || keys[2] === "reasonCode") {
      return 64;
    }
    if (keys[2] === "recipient") {
      return 256;
    }
    return keys[2] === "peerListPreview" ? 64 : false;
  }
  if (keys[2] === "peerListPreview") {
    if (keys.length === 4) {
      return keys[3] === "count" || keys[3] === "rows" ? 64 : false;
    }
    if (keys.length === 5 && keys[3] === "rows" && typeof keys[4] === "number") {
      return keys[4] < COMPACT_PREVIEW_LINES - 1 ? 256 : false;
    }
  }
  return false;
}
const PAGE_CHARS = 32 * 1024;
const callFields = new Set(["type", "id", "name"]);
const textFields = new Set(["text", "thinking"]);
const metadata: Projection = (keys, root) => {
  if (
    keys[0] === "message" &&
    keys[1] === "content" &&
    keys.length > 3 &&
    !callFields.has(String(keys[3]))
  ) {
    if (typeof keys[2] !== "number" || keys[3] !== "arguments") {
      return false;
    }
    if (keys.length === 4) {
      // Keep the container without retaining an unbounded string in its place.
      return 1;
    }
    return keys.length === 5 && toolTargetFieldLimit(keys[4]);
  }
  return nativeProjection(keys, root);
};
const toolCallProjection: Projection = (keys) => {
  if (keys.length === 0) {
    return true;
  }
  if (keys[0] !== "message") {
    return false;
  }
  if (keys.length === 1) {
    return true;
  }
  if (keys[1] !== "content") {
    return false;
  }
  if (keys.length <= 3) {
    return true;
  }
  if (keys[3] === "arguments") {
    return true;
  }
  return keys.length === 4 && callFields.has(String(keys[3])) && JOURNAL_CONTENT_PREVIEW_UNITS;
};
function contentIndex(keys: readonly (string | number)[]): number | undefined {
  if (keys[0] !== "message" || keys[1] !== "content") {
    return undefined;
  }
  if (keys.length === 2) {
    return -1;
  }
  return typeof keys[2] === "number" && textFields.has(String(keys[3])) ? keys[2] : undefined;
}
function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function sliceCodePoints(text: string, from: number, to: number): string {
  let utf16Start = 0;
  let utf16End = text.length;
  let cp = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (cp === from) {
      utf16Start = i;
    }
    if (cp === to) {
      utf16End = i;
      break;
    }
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    cp += 1;
  }
  return text.slice(utf16Start, utf16End);
}

class TextPage {
  private chars = 0;
  private carry?: { index: number; text: string } | undefined;
  private readonly text = new Map<number, string>();
  private readonly start: number;
  constructor(page: number) {
    this.start = page * PAGE_CHARS;
  }
  add(index: number, chunk: string): void {
    const previous = this.carry;
    this.carry = undefined;
    if (previous && previous.index !== index) {
      this.take(previous.index, previous.text);
    }
    const text = previous?.index === index ? previous.text + chunk : chunk;
    const last = text.charCodeAt(text.length - 1);
    const pending = last >= 0xd800 && last <= 0xdbff;
    this.take(index, pending ? text.slice(0, -1) : text);
    if (pending) {
      this.carry = { index, text: text.slice(-1) };
    }
  }
  private take(index: number, text: string): void {
    if (text.length === 0) {
      return;
    }
    const length = countCodePoints(text);
    const from = Math.max(0, this.start - this.chars);
    const to = Math.min(length, this.start + PAGE_CHARS - this.chars);
    if (to > from) {
      const piece = from === 0 && to === length ? text : sliceCodePoints(text, from, to);
      this.text.set(index, (this.text.get(index) ?? "") + piece);
    }
    this.chars += length;
  }
  finish(value: UnknownRecord, page: number): ConversationPage {
    if (this.carry) {
      this.take(this.carry.index, this.carry.text);
    }
    const message = { ...recordAt(value, "message") };
    if (typeof message["content"] === "string") {
      message["content"] = this.text.get(-1) ?? "";
    }
    if (Array.isArray(message["content"])) {
      for (const [index, block] of (message["content"] as unknown[]).entries()) {
        if (isRecord(block) && typeof block["type"] === "string" && textFields.has(block["type"])) {
          block[block["type"]] = this.text.get(index) ?? "";
        }
      }
    }
    return { message, page, pages: Math.max(1, Math.ceil(this.chars / PAGE_CHARS)) };
  }
}
export interface ConversationPage {
  message: UnknownRecord;
  page: number;
  pages: number;
}

interface ToolBatch {
  entry: NativeRecord;
  calls: ReadonlyMap<string, UnknownRecord>;
}

function toolCalls(content: unknown): Map<string, UnknownRecord> {
  const calls = new Map<string, UnknownRecord>();
  if (isUnknownArray(content)) {
    for (const part of content) {
      if (!isRecord(part) || part["type"] !== "toolCall") {
        continue;
      }
      const id = part["id"];
      if (typeof id === "string" && !calls.has(id)) {
        calls.set(id, part);
      }
    }
  }
  return calls;
}

function unreturnedBatch(entries: readonly NativeRecord[]): ToolBatch | undefined {
  const returned = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const message = recordAt(entry?.value, "message");
    if (message?.["role"] === "toolResult") {
      const id = message["toolCallId"];
      if (typeof id === "string") {
        returned.add(id);
      }
      continue;
    }
    if (!entry || message?.["role"] !== "assistant") {
      break;
    }
    const calls = toolCalls(message["content"]);
    const stop = message["stopReason"];
    // A failure thrown during execution can end the run with a separate assistant
    // error instead of emitting a tool result. Keep the failed batch next to it.
    if (calls.size === 0 && returned.size === 0 && (stop === "error" || stop === "aborted")) {
      continue;
    }
    for (const id of returned) {
      calls.delete(id);
    }
    return calls.size > 0 ? { entry, calls } : undefined;
  }
  return undefined;
}

/** Native indexing owns ancestry and publication; only requested message pages are hydrated. */
export class ConversationJournal {
  readonly native: NativeJournal;
  private branch?: { length: number; leaf: string | null | undefined; entries: NativeRecord[] };
  private readonly toolBatches = new WeakMap<NativeRecord, ToolBatch | null>();
  private openBatch?: { entries: readonly NativeRecord[]; batch: ToolBatch | undefined };
  private cut?: {
    before: number | undefined;
    through: number | undefined;
    length: number;
    leaf: string | null;
  };
  constructor(file: string, sessionId: string, end?: TranscriptEnd) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Child journal is not a regular file.");
    }
    this.native = new NativeJournal(file, "live", true, {
      readBytes: 256 * 1024,
      select: metadata,
      prefix: end?.entryId === undefined ? end?.prefix : undefined,
    });
    if (this.native.records[0]?.value.id !== sessionId) {
      throw new Error("Native journal identity does not match this child.");
    }
  }
  historicalLeaf(end: TranscriptEnd): string | null {
    const { byId, records, prefixEnd: through } = this.native;
    if (end.entryId !== undefined && byId.has(end.entryId)) {
      return end.entryId;
    }
    // At most one pass through the already indexed prefix, then only new records. An
    // unconfirmed end never becomes an unbounded read of the current journal tip.
    const before = through === undefined ? end.before : end.settledBefore;
    const cut =
      this.cut !== undefined && this.cut.before === before && this.cut.through === through
        ? this.cut
        : { before, through, length: 1, leaf: null };
    for (; cut.length < records.length; cut.length++) {
      const record = records[cut.length];
      if (record !== undefined && through !== undefined && record.end > through) {
        break;
      }
      if (
        record !== undefined &&
        (before === undefined || Date.parse(record.value.timestamp ?? "") < before)
      ) {
        cut.leaf = record.value.id;
      }
    }
    this.cut = cut;
    return cut.leaf;
  }

  entries(requested?: string | null): NativeRecord[] {
    const leaf =
      typeof requested === "string" && !this.native.byId.has(requested) ? undefined : requested;
    if (
      this.branch === undefined ||
      this.branch.leaf !== leaf ||
      (leaf === undefined && this.branch.length !== this.native.records.length)
    ) {
      this.branch = {
        length: this.native.records.length,
        leaf,
        entries: this.native.branch(leaf).filter((entry) => entry.value.type === "message"),
      };
    }
    return this.branch.entries;
  }
  unreturnedBatch(entries: readonly NativeRecord[]): ToolBatch | undefined {
    // Only the batch at this branch's cutoff can be open. In particular a fork
    // can inherit its parent's call to delegate without inheriting that result.
    if (this.openBatch?.entries !== entries) {
      this.openBatch = { entries, batch: unreturnedBatch(entries) };
    }
    return this.openBatch.batch;
  }
  private resultBatch(id: string, result: string): ToolBatch | undefined {
    const resultEntry = this.native.byId.get(result);
    const message = recordAt(resultEntry?.value, "message");
    if (
      resultEntry?.value.type !== "message" ||
      message?.["role"] !== "toolResult" ||
      message["toolCallId"] !== id
    ) {
      return undefined;
    }
    return this.toolBatch(resultEntry);
  }
  private toolBatch(result: NativeRecord): ToolBatch | undefined {
    // Pi publishes an assistant turn, then its tool results before the next turn.
    // Share the indexed batch across its results and any intervening journal metadata.
    const traversed: NativeRecord[] = [];
    let current: NativeRecord | undefined = result;
    let batch: ToolBatch | null = null;
    while (current !== undefined) {
      const cached = this.toolBatches.get(current);
      if (cached !== undefined) {
        batch = cached;
        break;
      }
      traversed.push(current);
      const currentMessage = recordAt(current.value, "message");
      if (currentMessage?.["role"] === "assistant") {
        batch = { entry: current, calls: toolCalls(currentMessage["content"]) };
        break;
      }
      const parentId: NativeRecord["value"]["parentId"] = current.value.parentId;
      const parent: NativeRecord | undefined =
        typeof parentId === "string" ? this.native.byId.get(parentId) : undefined;
      current = parent !== undefined && parent.start < current.start ? parent : undefined;
    }
    for (const entry of traversed) {
      this.toolBatches.set(entry, batch);
    }
    return batch ?? undefined;
  }
  callTarget(id: string, result: string): ToolTarget | undefined {
    const part = this.resultBatch(id, result)?.calls.get(id);
    const name = part?.["name"];
    return toolTarget(part?.["arguments"], typeof name === "string" ? name : undefined);
  }
  async call(id: string, result: string, signal?: AbortSignal): Promise<UnknownRecord | undefined> {
    const batch = this.resultBatch(id, result);
    if (batch?.calls.has(id) !== true) {
      return undefined;
    }
    const projected = await this.native.project(batch.entry, toolCallProjection, undefined, signal);
    const content = recordAt(projected, "message")?.["content"];
    return Array.isArray(content)
      ? content.find(
          (part: unknown): part is UnknownRecord =>
            isRecord(part) && part["type"] === "toolCall" && part["id"] === id,
        )
      : undefined;
  }
  async page(
    entry: NativeRecord,
    page = 0,
    options: { signal?: AbortSignal | undefined; hideThinking?: boolean } = {},
  ): Promise<ConversationPage> {
    const text = new TextPage(page);
    const value = await this.native.project(
      entry,
      (keys, root) => {
        if (keys[0] === "message" && keys[1] === "errorMessage") {
          return true;
        }
        if (keys[0] === "message" && keys[1] === "details") {
          return intercomDetailsProjection(keys);
        }
        if (contentIndex(keys) !== undefined && keys.length > 2) {
          return 0;
        }
        return nativeProjection(keys, root);
      },
      (keys, chunk) => {
        const index = contentIndex(keys);
        if (index === undefined || (options.hideThinking === true && keys[3] === "thinking")) {
          return;
        }
        text.add(index, chunk);
      },
      options.signal,
    );
    return text.finish(value, page);
  }
}
