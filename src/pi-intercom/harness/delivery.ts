import * as fs from "node:fs";
import { basename } from "node:path";
import type { Completion } from "../../agent/notifications.ts";
import { hasVisibleText } from "../../shared/intercom-text.ts";
import { sliceUtf16Page } from "../../shared/utf16-page.ts";
import { formatInboundHeader, formatMessageBody, normalizeLine } from "../message-format.ts";
import type { LastMessageResult, Message, SessionInfo } from "../types.ts";
import { isRecord } from "../validation.ts";
import type { HarnessKind } from "./types.ts";

const TAIL_CHUNK_BYTES = 64 * 1024;
export const MAX_EXTERNAL_PEER_NAME_LENGTH = 64;

export { hasVisibleText };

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
  return isRecord(details) && typeof details["id"] === "string" ? details["id"] : notice.id;
}

function completionStatusLabel(notice: Completion): string {
  const details = notice.message.details;
  if (isRecord(details) && typeof details["status"] === "string") {
    return details["status"];
  }
  const result = isRecord(details) && isRecord(details["result"]) ? details["result"] : undefined;
  return typeof result?.["status"] === "string" ? result["status"] : "settled";
}

export function formatExternalAgentNotice(notice: Completion): {
  readonly title: string;
  readonly text: string;
} {
  const runId = completionRunId(notice);
  const shortId = runId.slice(0, 8);
  const body = completionContentText(notice.message.content);
  const status = completionStatusLabel(notice);
  return {
    title: `Child run ${status} (${shortId})`,
    text: `**Child run ${status}** (\`id\`: \`${runId}\`) — use the \`agent_runs\` MCP tool (\`inspect\`, \`continue\`, \`stop\`) if follow-up is needed.\n\n${body}`,
  };
}

function readChunkFully(fd: number, target: Buffer, windowStart: number, readSize: number): number {
  let offset = 0;
  while (offset < readSize) {
    const bytesRead = fs.readSync(fd, target, offset, readSize - offset, windowStart + offset);
    if (bytesRead <= 0) {
      break;
    }
    offset += bytesRead;
  }
  return offset;
}

function emitLineBuffer(
  lineBuf: Buffer,
  byteOffset: number,
  onLine: (line: string, byteOffset: number) => boolean,
): boolean {
  const lineEnd =
    lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
      ? lineBuf.length - 1
      : lineBuf.length;
  return onLine(lineBuf.subarray(0, lineEnd).toString("utf8"), byteOffset);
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
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) {
      scanRangeFromTail({ fd, start: 0, end: stat.size }, onLine);
    }
  } catch {
    // The transcript may have disappeared or changed while being read.
  } finally {
    fs.closeSync(fd);
  }
}

const MAX_TRANSCRIPT_LINE_BYTES = 16 * 1024 * 1024;
const DISCARDED_ROW = Buffer.alloc(0);

class TailLineCarry {
  private readonly parts: Buffer[] = [];
  private bytes = 0;
  private oversized = false;

  append(part: Buffer): void {
    if (this.oversized) {
      return;
    }
    if (this.bytes + part.length > MAX_TRANSCRIPT_LINE_BYTES) {
      this.parts.length = 0;
      this.oversized = true;
      return;
    }
    if (part.length > 0) {
      this.parts.push(Buffer.from(part));
      this.bytes += part.length;
    }
  }

  take(head: Buffer | undefined): Buffer {
    const result =
      this.oversized ||
      head === DISCARDED_ROW ||
      this.bytes + (head?.length ?? 0) > MAX_TRANSCRIPT_LINE_BYTES
        ? DISCARDED_ROW
        : this.join(head);
    this.parts.length = 0;
    this.bytes = 0;
    this.oversized = false;
    return result;
  }

  private join(head: Buffer | undefined): Buffer {
    if (this.parts.length === 0) {
      return head === undefined ? Buffer.alloc(0) : Buffer.from(head);
    }
    this.parts.reverse();
    return Buffer.concat(head === undefined ? this.parts : [head, ...this.parts]);
  }
}

/** Scan a snapshot backwards. Carry only the last row between appends, including partial UTF-8.
 * An internal sentinel tells the next scan to skip the remainder of an oversized or interrupted row. */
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
  let trailing: Buffer | undefined;
  const carry = new TailLineCarry();
  let position = end;
  const chunkBuf = Buffer.allocUnsafe(Math.min(TAIL_CHUNK_BYTES, Math.max(0, end - start)));
  while (position > start) {
    const readSize = Math.min(TAIL_CHUNK_BYTES, position - start);
    position -= readSize;
    if (readChunkFully(fd, chunkBuf, position, readSize) !== readSize) {
      return DISCARDED_ROW;
    }
    const slice = chunkBuf.subarray(0, readSize);
    const lastNewline = slice.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      carry.append(slice);
      continue;
    }
    const tailLine = carry.take(slice.subarray(lastNewline + 1));
    if (trailing === undefined) {
      trailing = tailLine;
    }
    if (
      tailLine !== DISCARDED_ROW &&
      emitLineBuffer(tailLine, position + lastNewline + 1, onLine)
    ) {
      return trailing;
    }
    const boundary = scanChunkRows(slice, lastNewline, position, onLine);
    if (boundary === undefined) {
      return trailing;
    }
    carry.append(slice.subarray(0, boundary));
  }
  const first = carry.take(prefix);
  if (first.length > 0) {
    emitLineBuffer(first, start - (prefix?.length ?? 0), onLine);
  }
  return trailing === undefined ? first : trailing;
}

function scanChunkRows(
  slice: Buffer,
  end: number,
  position: number,
  onLine: (line: string, byteOffset: number) => boolean,
): number | undefined {
  let lineLimit = end;
  while (lineLimit > 0) {
    const newline = slice.lastIndexOf(0x0a, lineLimit - 1);
    if (newline === -1) {
      break;
    }
    const lineStart = newline + 1;
    if (emitLineBuffer(slice.subarray(lineStart, lineLimit), position + lineStart, onLine)) {
      return undefined;
    }
    lineLimit = newline;
  }
  return lineLimit;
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
  const { text, offset, endOffset } = sliceUtf16Page(fullText, options.offset, limit);
  return {
    session,
    entryId,
    text,
    offset,
    totalLength: fullText.length,
    ...(endOffset < fullText.length ? { nextOffset: endOffset } : {}),
    ...(latestTurnError ? { latestTurnError } : {}),
  };
}
