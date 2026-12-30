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
function validSecondByte(lead: number, second: number): boolean {
  if (lead === 0xe0) {
    return second >= 0xa0 && second <= 0xbf;
  }
  if (lead === 0xed) {
    return second >= 0x80 && second <= 0x9f;
  }
  if (lead === 0xf0) {
    return second >= 0x90 && second <= 0xbf;
  }
  if (lead === 0xf4) {
    return second >= 0x80 && second <= 0x8f;
  }
  return continuation(second);
}
/** Number of bytes from `start` (up to `end`) forming a valid UTF-8 scalar or prefix of one. */
function validUtf8Prefix(bytes: Buffer, start: number, end: number): number {
  const lead = bytes[start];
  if (lead === undefined) {
    return 0;
  }
  const expected = width(lead);
  if (expected === 1 || start + 1 >= end) {
    return 1;
  }
  const second = bytes[start + 1];
  if (second === undefined || !validSecondByte(lead, second)) {
    return 0;
  }
  let length = 2;
  const max = Math.min(end - start, expected);
  while (length < max && continuation(bytes[start + length])) {
    length++;
  }
  return length === max ? length : 0;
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
/** Read one complete valid 2..4-byte UTF-8 scalar when `length` was smaller than its width. */
function readSingleScalar(
  fd: number,
  position: number,
  limit: number,
  lead: number | undefined,
): Buffer | undefined {
  if (lead === undefined) {
    return undefined;
  }
  const expected = width(lead);
  if (expected <= 1 || position + expected > limit) {
    return undefined;
  }
  const buffer = Buffer.allocUnsafe(expected);
  const read = fs.readSync(fd, buffer, 0, expected, position);
  return read === expected && validUtf8Prefix(buffer, 0, read) === expected ? buffer : undefined;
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
    const bytes = Buffer.allocUnsafe(Math.max(0, Math.min(length, limit - offset)));
    const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
    const { start, end: boundary } = utf8Bounds(bytes, count, offset + count < size);
    const scalar =
      offset + count < limit && boundary === 0 && count > 0
        ? readSingleScalar(fd, offset, limit, bytes[0])
        : undefined;
    if (scalar !== undefined) {
      const end = lineEnd(scalar, options.maxLines);
      const more = offset + end < limit;
      return {
        bytes: scalar.subarray(0, end),
        offset,
        size,
        ...(more ? { nextOffset: offset + end } : {}),
      };
    }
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
