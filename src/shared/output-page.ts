import * as fs from "node:fs";
interface OutputPageOptions {
  readonly offset?: number | undefined;
  readonly endOffset?: number | undefined;
  readonly length?: number | undefined;
  readonly maxLines?: number | undefined;
}
function invalidOffset(offset: number | undefined): boolean {
  return offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0);
}
function pageLength(options: OutputPageOptions): number {
  const length = options.length ?? 64 * 1024;
  if (!Number.isSafeInteger(length) || length < 1 || length > 1024 * 1024) {
    throw new Error("Invalid output page");
  }
  if (invalidOffset(options.offset) || invalidOffset(options.endOffset)) {
    throw new Error("Invalid output page");
  }
  return length;
}
function width(lead: number): number {
  if (lead < 0xc2 || lead > 0xf4) {
    return 1;
  }
  if (lead < 0xe0) {
    return 2;
  }
  return lead < 0xf0 ? 3 : 4;
}
function continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}
function utf8Bounds(bytes: Buffer, count: number, more: boolean): { start: number; end: number } {
  let start = 0;
  let end = count;
  while (start < end && continuation(bytes[start])) {
    start++;
  }
  if (more && end > start) {
    let last = end - 1;
    while (last >= start && continuation(bytes[last])) {
      last--;
    }
    const lead = bytes[last];
    if (lead === undefined || last + width(lead) > end) {
      end = last;
    }
  }
  return { start, end };
}
/** Keep the last included LF. Decoding malformed bytes can expand them, so all cuts
 * and cursors must be determined in the original byte range. */
function lineEnd(bytes: Buffer, maxLines: number | undefined): number {
  if (maxLines === undefined) {
    return bytes.length;
  }
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new Error("Invalid output page");
  }
  let offset = 0;
  for (let lines = 0; lines < maxLines; lines++) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline === -1) {
      return bytes.length;
    }
    offset = newline + 1;
  }
  return offset;
}
/** Keep raw offsets available to callers that need to snap a cut to a newline. */
export function readOutputBytes(
  file: string,
  options: OutputPageOptions = {},
): {
  bytes: Buffer;
  offset: number;
  nextOffset?: number;
  size: number;
} {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = pageLength(options);
    const limit = Math.min(size, options.endOffset ?? size);
    const offset = Math.min(size, options.offset ?? Math.max(0, limit - length));
    const bytes = Buffer.alloc(Math.max(0, Math.min(length, limit - offset)));
    const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
    const { start, end: boundary } = utf8Bounds(bytes, count, offset + count < size);
    const end = start + lineEnd(bytes.subarray(start, boundary), options.maxLines);
    // If the exclusive bound bisects a scalar, it can't be completed by paging.
    const more = offset + count < limit || end < boundary;
    return {
      bytes: bytes.subarray(start, end),
      offset: offset + start,
      size,
      ...(more ? { nextOffset: offset + end } : {}),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read a UTF-8 page or tail without reading its preceding output. */
export function readOutputPage(
  file: string,
  options: OutputPageOptions = {},
): {
  text: string;
  offset: number;
  nextOffset?: number;
  size: number;
  endOffset?: number;
  truncated?: boolean;
} {
  const { bytes, ...page } = readOutputBytes(file, options);
  return {
    ...page,
    text: bytes.toString("utf8"),
    ...(options.endOffset === undefined
      ? {}
      : { truncated: page.nextOffset !== undefined, endOffset: page.offset + bytes.length }),
  };
}
