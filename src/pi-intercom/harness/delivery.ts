import * as fs from "node:fs";
import { basename } from "node:path";
import type { Completion } from "../../agent/notifications.ts";
import { formatInboundHeader, formatMessageBody, normalizeLine } from "../message-format.ts";
import type { LastMessageResult, Message, SessionInfo } from "../types.ts";
import { isRecord } from "../validation.ts";
import type { HarnessKind } from "./types.ts";

const TAIL_CHUNK_BYTES = 64 * 1024;
export const MAX_EXTERNAL_PEER_NAME_LENGTH = 64;

// Standalone harnesses run without pi-tui. Match its CSI, OSC, APC and DCS
// sequences, including cursor markers that Node's stripVTControlCharacters leaves behind.
const terminalSequences =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)/gu;
// A cluster occupies cells if it has a printing base or only terminal spacing marks.
const printingBase =
  /[^\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]/v;
const spacingMarks =
  /^(?:[\p{Spacing_Mark}--[\u1734\u302e\u302f]]|[\u065f\u0f7f\u102b\u102c\u1031\u1033-\u1035\u1038\u103a-\u103e])+$/v;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function hasVisibleText(text: string): boolean {
  for (const { segment } of graphemes.segment(text.replaceAll(terminalSequences, ""))) {
    const trimmed = segment.trim();
    if (printingBase.test(trimmed) || spacingMarks.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function defaultExternalModelLabel(
  harness: HarnessKind,
  modelName: string | undefined,
): string {
  const normalized = normalizeLine(modelName);
  if (normalized === undefined || normalized.toLowerCase() === "auto") {
    return harness;
  }
  return `${harness} (${normalized})`;
}

export function defaultExternalPeerName(harness: HarnessKind, cwd: string): string {
  const base = normalizeLine(basename(cwd.replace(/\/+$/, "")));
  if (base === undefined) {
    return harness;
  }
  return `${harness}-${base}`.slice(0, MAX_EXTERNAL_PEER_NAME_LENGTH);
}

export function formatExternalInboundMessage(from: SessionInfo, message: Message): string {
  return `${formatInboundHeader(from, message, "mcp")}\n\n${formatMessageBody(message)}`;
}

export function formatExternalInboundTitle(from: SessionInfo): string {
  const sender = from.name !== undefined && from.name !== "" ? from.name : from.id.slice(0, 8);
  return `Intercom from ${sender}`;
}

function completionContentText(content: Completion["message"]["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function completionRunId(notice: Completion): string {
  const details = notice.message.details;
  return isRecord(details) && typeof details.id === "string" ? details.id : notice.id;
}

function completionStatusLabel(notice: Completion): string {
  const details = notice.message.details;
  if (isRecord(details) && typeof details.status === "string") {
    return details.status;
  }
  const result = isRecord(details) && isRecord(details.result) ? details.result : undefined;
  return typeof result?.status === "string" ? result.status : "settled";
}

export function formatExternalAgentNotice(notice: Completion): {
  readonly title: string;
  readonly text: string;
} {
  const runId = completionRunId(notice);
  const shortId = runId.slice(0, 8);
  const body = completionContentText(notice.message.content);
  switch (notice.message.customType) {
    case "agent-escalation":
      return {
        title: `Overseer checkpoint (${shortId})`,
        text: `**Overseer checkpoint paused child run** (\`id\`: \`${runId}\`)\n\n${body}`,
      };
    case "overseer-note":
      return {
        title: `Overseer heads-up (${shortId})`,
        text: `**Overseer non-blocking heads-up** (\`id\`: \`${runId}\`)\n\n${body}`,
      };
    default: {
      const status = completionStatusLabel(notice);
      return {
        title: `Child run ${status} (${shortId})`,
        text: `**Child run ${status}** (\`id\`: \`${runId}\`) — use the \`agent_runs\` MCP tool (\`inspect\`, \`continue\`, \`stop\`) if follow-up is needed.\n\n${body}`,
      };
    }
  }
}

function emitBufferLinesFromEnd(
  combined: Buffer,
  chunkStartOffset: number,
  onLine: (line: string, byteOffset: number) => boolean,
): { readonly stopped: boolean; readonly carry: Buffer } {
  let end = combined.length;
  let newline = combined.lastIndexOf(0x0a, end - 1);
  while (newline !== -1) {
    const lineStart = newline + 1;
    const lineEnd = end > lineStart && combined[end - 1] === 0x0d ? end - 1 : end;
    if (
      onLine(combined.subarray(lineStart, lineEnd).toString("utf8"), chunkStartOffset + lineStart)
    ) {
      return { stopped: true, carry: Buffer.alloc(0) };
    }
    end = newline;
    newline = end > 0 ? combined.lastIndexOf(0x0a, end - 1) : -1;
  }
  return { stopped: false, carry: Buffer.from(combined.subarray(0, end)) };
}

/**
 * Scans newline-delimited lines from the end of a file in bounded chunks without reading the full
 * file into memory. Keeps raw byte carry across chunk boundaries so multi-byte UTF-8 sequences are
 * never split, and supplies each line's immutable byte offset from file start. Stops early when
 * `onLine` returns `true`.
 */
export function scanLinesFromTail(
  filePath: string,
  onLine: (line: string, byteOffset: number) => boolean,
): void {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return;
  }
  try {
    scanRangeFromTail({ fd, start: 0, end: fs.fstatSync(fd).size }, onLine);
  } finally {
    fs.closeSync(fd);
  }
}

/** Scan a snapshot backwards. Carry only the unterminated final row between appends,
 * including incomplete UTF-8 bytes. Never re-read a byte from the previous snapshot. */
export function scanRangeFromTail(
  {
    fd,
    start,
    end,
    prefix,
  }: {
    readonly fd: number;
    readonly start: number;
    readonly end: number;
    readonly prefix?: Buffer | undefined;
  },
  onLine: (line: string, byteOffset: number) => boolean,
): Buffer {
  let position = end;
  let trailing: Buffer | undefined;
  let carry: Buffer = Buffer.alloc(0);
  const chunkBuf = Buffer.allocUnsafe(TAIL_CHUNK_BYTES);
  while (position > start) {
    const readSize = Math.min(TAIL_CHUNK_BYTES, position - start);
    position -= readSize;
    const bytesRead = fs.readSync(fd, chunkBuf, 0, readSize, position);
    if (bytesRead <= 0) {
      break;
    }
    const slice = chunkBuf.subarray(0, bytesRead);
    const combined = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
    if (trailing === undefined) {
      const newline = combined.lastIndexOf(0x0a);
      if (newline >= 0) {
        trailing = Buffer.from(combined.subarray(newline + 1));
      }
    }
    const result = emitBufferLinesFromEnd(combined, position, onLine);
    if (result.stopped) {
      return trailing ?? Buffer.alloc(0);
    }
    carry = result.carry;
  }
  const first = initialRow(prefix, carry, start, onLine);
  return trailing ?? first;
}

function initialRow(
  prefix: Buffer | undefined,
  chunk: Buffer,
  start: number,
  onLine: (line: string, byteOffset: number) => boolean,
): Buffer {
  const carry = prefix && prefix.length > 0 ? Buffer.concat([prefix, chunk]) : chunk;
  if (carry.length > 0) {
    const lineEnd = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
    onLine(carry.subarray(0, lineEnd).toString("utf8"), start - (prefix?.length ?? 0));
  }
  return carry;
}

export function emptyExternalLastResult(options: {
  readonly session: SessionInfo;
  readonly entryId: string | undefined;
  readonly missingError: string;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
}): LastMessageResult {
  if (options.entryId !== undefined) {
    return { error: options.missingError };
  }
  return {
    session: options.session,
    entryId: null,
    text: "",
    offset: 0,
    totalLength: 0,
    ...(options.latestTurnError ? { latestTurnError: options.latestTurnError } : {}),
  };
}

export function sliceLastPage(options: {
  readonly session: SessionInfo;
  readonly entryId: string;
  readonly fullText: string;
  readonly offset: number;
  readonly limit: number;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
}): LastMessageResult {
  const { session, entryId, fullText, limit, latestTurnError } = options;
  const offset = alignPageOffset(fullText, Math.min(options.offset, fullText.length));
  const end = alignPageEnd(fullText, offset, Math.min(fullText.length, offset + limit));
  return {
    session,
    entryId,
    text: fullText.slice(offset, end),
    offset,
    totalLength: fullText.length,
    ...(end < fullText.length ? { nextOffset: end } : {}),
    ...(latestTurnError ? { latestTurnError } : {}),
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function alignPageOffset(text: string, offset: number): number {
  return offset > 0 &&
    offset < text.length &&
    isHighSurrogate(text.charCodeAt(offset - 1)) &&
    isLowSurrogate(text.charCodeAt(offset))
    ? offset - 1
    : offset;
}

function alignPageEnd(text: string, start: number, end: number): number {
  if (
    end <= start ||
    end >= text.length ||
    !isHighSurrogate(text.charCodeAt(end - 1)) ||
    !isLowSurrogate(text.charCodeAt(end))
  ) {
    return end;
  }
  return end - start > 1 ? end - 1 : end + 1;
}
