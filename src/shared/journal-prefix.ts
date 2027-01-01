import { hash } from "node:crypto";
import * as fs from "node:fs";
import { int, obj, str, type Static } from "@earendil-works/pi-schema";

export const journalPrefixSchema = obj({
  dev: str(),
  ino: str(),
  bytes: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  tail: str(),
});
export type JournalPrefix = Static<typeof journalPrefixSchema>;

function tailDigest(fd: number, bytes: number): string | undefined {
  const buffer = Buffer.allocUnsafe(Math.min(bytes, 4096));
  if (
    fs.readSync(fd, buffer, 0, buffer.length, bytes - buffer.length) !== buffer.length ||
    buffer.at(-1) !== 10
  ) {
    return;
  }
  return hash("sha256", buffer);
}

/** A best-effort observation watermark, taken before any successor can append. */
export function captureJournalPrefix(file: string): JournalPrefix | undefined {
  try {
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const bytes = Number(stat.size);
      if (!stat.isFile() || bytes <= 0 || !Number.isSafeInteger(bytes)) {
        return;
      }
      const tail = tailDigest(fd, bytes);
      return tail === undefined
        ? undefined
        : { dev: stat.dev.toString(), ino: stat.ino.toString(), bytes, tail };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Observation metadata must never affect continuation.
    return;
  }
}

export function verifyJournalPrefix(
  fd: number,
  stat: fs.BigIntStats,
  prefix: JournalPrefix,
): number | undefined {
  if (
    !stat.isFile() ||
    stat.dev.toString() !== prefix.dev ||
    stat.ino.toString() !== prefix.ino ||
    Number(stat.size) < prefix.bytes
  ) {
    return;
  }
  try {
    return tailDigest(fd, prefix.bytes) === prefix.tail ? prefix.bytes : undefined;
  } catch {
    return;
  }
}
